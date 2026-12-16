"""Immutable local evidence snapshots; agents never edit host source files."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
import zipfile
from decimal import Decimal
from pathlib import Path
from xml.etree import ElementTree

from .models import TASK_INPUT_FILENAME, MaterialManifest
from .store import uid


def digest(data):
    return hashlib.sha256(data).hexdigest()


def _copy_context(source, target):
    hash_ = hashlib.sha256()
    size = 0
    with source.open("rb") as stream, target.open("wb") as output:
        for data in iter(lambda: stream.read(64 * 1024), b""):
            output.write(data)
            hash_.update(data)
            size += len(data)
    return {"sha256": hash_.hexdigest(), "size": size}


def authorized_test_files(files, task):
    """Resolve an explicit test catalog against the attached Material snapshots."""
    if task is None:
        return []
    by_locator = {file["locator"]: file for file in files}
    selected = []
    for field, role in (
        ("input_locators", "input"),
        ("shared_reference_locators", "reference"),
    ):
        for locator in dict.fromkeys(task.get(field) or []):
            file = by_locator.get(locator)
            if file is None or file["role"] != role:
                raise ValueError(
                    f"{field} must name attached Material files with role {role}"
                )
            selected.append(file)
    return selected


def verified_json(data):
    """JSON with distinct object keys, exact decimals and no non-JSON constants."""
    def object_pairs(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError("duplicate JSON key")
        return obj

    def invalid_number(_):
        raise ValueError("non-finite JSON number")

    try:
        return json.loads(data.decode("utf-8"), object_pairs_hook=object_pairs,
                          parse_constant=invalid_number, parse_float=Decimal)
    except (ValueError, RecursionError, ArithmeticError):
        raise ValueError("Expected valid UTF-8 JSON with unique keys") from None


def _same_json(expected, actual):
    # Avoid Python's True == 1, and preserve integer-only fields such as cents.
    if type(expected) is not type(actual):
        return False
    if isinstance(expected, dict):
        return expected.keys() == actual.keys() and all(
            _same_json(v, actual[k]) for k, v in expected.items()
        )
    if isinstance(expected, list):
        return len(expected) == len(actual) and all(_same_json(a, b) for a, b in zip(expected, actual))
    return expected == actual


def json_checks(files, artifacts):
    # A corrected delivery in a later material replaces the previous reference for that path.
    references = {f["verify_json_as"]: f for f in files if f.get("verify_json_as")}
    outputs = {a["locator"]: a for a in artifacts}
    checks = []
    for path, ref in references.items():
        data = Path(ref["snapshot"]).read_bytes()
        if digest(data) != ref["sha256"]:
            raise ValueError("reference snapshot integrity check failed")
        expected = verified_json(data)
        output = outputs.get("test/" + path)
        passed = False
        if output:
            actual = Path(output["snapshot"]).read_bytes()
            if digest(actual) != output["sha256"]:
                raise ValueError("output changed during verification")
            try:
                passed = _same_json(expected, verified_json(actual))
            except (ValueError, RecursionError):
                passed = False
        checks.append({"kind": "json_equals", "path": path, "passed": passed})
    return checks


def snapshot(root, manifest, config, *, input_bytes=None):
    manifest = MaterialManifest.model_validate(manifest)
    targets = [f.verify_json_as for f in manifest.files if f.verify_json_as]
    if len(set(targets)) != len(targets):
        raise ValueError("duplicate verify_json_as output path")
    if input_bytes is not None and len(manifest.files) == 1000:
        raise ValueError("material bundle may contain at most 1000 attachments")
    material_id = uid("material")
    directory = Path(root) / "materials" / material_id
    directory.mkdir(parents=True, mode=0o700)
    refs = [
        {
            "path": manifest.context_path,
            "role": "context",
            "description": "Complete host context",
        }
    ] if manifest.context_path is not None else []
    refs.extend(f.model_dump(exclude_none=True) for f in manifest.files)
    if not refs and input_bytes is None:
        raise ValueError("material needs a context or files")
    files, total = [], 0

    def write_attachment(file, data):
        nonlocal total
        size = len(data)
        if size > config.max_file_bytes:
            raise ValueError(f"material file exceeds max_file_bytes: {Path(file['path']).name}")
        total += size
        if total > config.max_bundle_bytes:
            raise ValueError("material bundle exceeds max_bundle_bytes")
        target = Path(file["snapshot"])
        target.write_bytes(data)
        os.chmod(target, 0o400)
        files.append({**file, "sha256": digest(data), "size": size})

    try:
        for index, ref in enumerate(refs):
            source = Path(ref["path"]).expanduser().resolve(strict=True)
            if not source.is_file():
                raise ValueError("material paths must be regular files")
            target = directory / (str(index) + source.suffix.lower())
            file = {
                **ref,
                "path": str(source),
                "locator": f"{material_id}/{index}",
                "snapshot": str(target),
            }
            if ref["role"] == "context":
                files.append({**file, **_copy_context(source, target)})
                os.chmod(target, 0o400)
                continue
            with source.open("rb") as stream:
                data = stream.read(config.max_file_bytes + 1)
            if ref.get("verify_json_as"):
                verified_json(data)
            write_attachment(file, data)
        if input_bytes is not None:
            target = directory / TASK_INPUT_FILENAME
            write_attachment({
                "path": str(target),
                "snapshot": str(target),
                "locator": f"{material_id}/{len(refs)}",
                "role": "input",
                "description": "Current user request",
            }, input_bytes)
        return {
            "id": material_id,
            "manifest": manifest.model_dump(),
            "files": files,
            "status": "ready",
            "name": Path(refs[0]["path"]).name if refs else TASK_INPUT_FILENAME,
        }
    except BaseException:
        shutil.rmtree(directory)
        raise


def latest_context(files):
    """Return the most recent context file; a later context replaces earlier ones."""
    return next((file for file in reversed(files) if file["role"] == "context"), None)


def current_files(files):
    """Leave out the context files that a later context replaced."""
    latest = latest_context(files)
    return [file for file in files if file["role"] != "context" or file is latest]


def drop_unchanged_context(data, files):
    """Leave the context out of a new material when it repeats the latest stored context."""
    stored, context = latest_context(files), latest_context(data["files"])
    if stored is None or context is None or context["sha256"] != stored["sha256"]:
        return data
    Path(context["snapshot"]).unlink()
    remaining = [file for file in data["files"] if file is not context]
    return {
        **data,
        "manifest": {**data["manifest"], "context_path": None},
        "files": remaining,
        "name": Path(remaining[0]["path"]).name if remaining else data["name"],
    }


def read_snapshot_text(file):
    data = Path(file["snapshot"]).read_bytes()
    if digest(data) != file["sha256"]:
        raise ValueError("evidence snapshot integrity check failed")
    suffix = Path(file["path"]).suffix.lower()
    if suffix in {".docx", ".xlsx"}:
        # Extract text only, never evaluate formulas, macros or external links.
        with zipfile.ZipFile(file["snapshot"]) as archive:
            names = [
                n
                for n in archive.namelist()
                if (
                    n == "word/document.xml"
                    if suffix == ".docx"
                    else n == "xl/sharedStrings.xml"
                    or n.startswith("xl/worksheets/sheet")
                    and n.endswith(".xml")
                )
            ]
            if sum(archive.getinfo(n).file_size for n in names) > 16 * 1024 * 1024:
                raise ValueError("expanded document exceeds extraction limit")
            text = "\n".join(
                " ".join(ElementTree.fromstring(archive.read(n)).itertext())
                for n in sorted(names)
            )
    else:
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            raise ValueError(
                "unsupported binary evidence; provide a host-generated text extraction"
            ) from None
        if "\x00" in text:
            raise ValueError("binary evidence requires a text extraction")
    return text


def read_snapshot(file, *, max_chars=100000):
    text = read_snapshot_text(file)
    return {
        "text": text[:max_chars],
        "truncated": len(text) > max_chars,
        "sha256": file["sha256"],
        "locator": file["locator"],
    }


EVIDENCE_PAGE_CHARS = 8192


def evidence_page(text, offset, limit, query=None):
    total_chars = len(text)
    offset = min(offset, total_chars)
    match = text.find(query, offset) if query is not None else None
    if match == -1:
        return {
            "text": "",
            "offset": offset,
            "end_offset": offset,
            "next_offset": None,
            "total_chars": total_chars,
            "match_offset": None,
            "truncated": offset < total_chars,
        }
    if match is not None:
        offset = max(offset, match - min(512, limit // 4))
    end = min(offset + limit, total_chars)
    next_offset = end if match is None else match + len(query)
    return {
        "text": text[offset:end],
        "offset": offset,
        "end_offset": end,
        "next_offset": next_offset if next_offset < total_chars else None,
        "total_chars": total_chars,
        "match_offset": match,
        "truncated": offset > 0 or end < total_chars,
    }


def atomic_json(path, value):
    from .store import encode

    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, delete=False
    ) as stream:
        temporary = stream.name
        stream.write(encode(value))
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
