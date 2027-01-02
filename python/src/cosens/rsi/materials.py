"""Immutable local evidence snapshots; agents never edit host source files."""

from __future__ import annotations

import errno
import hashlib
import json
import os
import shutil
import stat
import tempfile
import zipfile
from decimal import Decimal
from pathlib import Path
from xml.etree import ElementTree

from pydantic import TypeAdapter

from .models import TASK_INPUT_FILENAME, EpisodeUUIDs, MaterialManifest, validate_task_input_text
from .store import uid

HOST_FILE_LIMIT = 20 * 1024 * 1024


def digest(data):
    return hashlib.sha256(data).hexdigest()


class MaterialError(ValueError):
    """Stable material diagnostics without absolute paths or payloads."""

    def __init__(self, message, issues):
        super().__init__(message)
        self.issues = issues


def check_count(count):
    if count > 1000:
        raise MaterialError("material bundle may contain at most 1000 attachments", [
            {"reason": "too_many_files", "actual": count, "limit": 1000}
        ])


def _inspect(manifest, config, text_size):
    if isinstance(manifest, dict) and isinstance(manifest.get("files"), list):
        check_count(len(manifest["files"]) + (text_size is not None))
    manifest = MaterialManifest.model_validate(manifest)
    targets = [f.verify_json_as for f in manifest.files if f.verify_json_as]
    if len(set(targets)) != len(targets):
        raise ValueError("duplicate verify_json_as output path")
    count = len(manifest.files) + (text_size is not None)
    check_count(count)
    refs = []
    if manifest.context_path is not None:
        refs.append({"path": manifest.context_path, "role": "context", "description": "Complete host context"})
    refs.extend(f.model_dump(exclude_none=True) for f in manifest.files)
    if not refs and text_size is None:
        raise ValueError("material needs a context or files")
    issues, sources = [], []
    total = context_bytes = 0

    def account(index, name, role, size, limit):
        nonlocal total
        total += size
        if size > limit:
            issues.append({"reason": "file_too_large", "index": index, "name": name,
                           "role": role, "actual": size, "limit": limit})

    for index, ref in enumerate(refs):
        role = ref["role"]
        try:
            source = Path(ref["path"]).expanduser().resolve(strict=True)
            info = source.stat()
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            raise MaterialError("material is unavailable", [
                {"reason": "file_unavailable", "index": index, "name": Path(ref["path"]).name, "role": role}
            ]) from None
        if not stat.S_ISREG(info.st_mode):
            raise MaterialError("material paths must be regular files", [
                {"reason": "not_regular_file", "index": index, "name": source.name, "role": role}
            ])
        if role == "context":
            context_bytes = info.st_size
        else:
            limit = HOST_FILE_LIMIT if role in ("input", "artifact") else config.max_file_bytes
            account(index, source.name, role, info.st_size, limit)
        sources.append((ref, source, info))
    if text_size is not None:
        account(len(refs), TASK_INPUT_FILENAME, "input", text_size, config.max_file_bytes)
    if total > config.max_bundle_bytes:
        issues.append({"reason": "bundle_too_large", "actual": total, "limit": config.max_bundle_bytes})
    return manifest, sources, {"attachment_count": count, "attachment_bytes": total,
                               "context_bytes": context_bytes, "issues": issues}


def preflight_materials(evidence, config):
    manifest = dict(evidence)
    if "episode_uuids" in manifest:
        TypeAdapter(EpisodeUUIDs).validate_python(manifest.pop("episode_uuids"))
    text_size = None
    if "input_text" in manifest:
        text_size = len(validate_task_input_text(manifest.pop("input_text")).encode("utf-8"))
    return _inspect(manifest, config, text_size)[2]


def _copy_checked(source, target, expected):
    def changed():
        raise MaterialError("material changed while taking snapshot",
                            [{"reason": "file_changed", "name": source.name}])

    def check(info):
        if not os.path.samestat(expected, info) or (
            expected.st_size, expected.st_mtime_ns, expected.st_ctime_ns
        ) != (info.st_size, info.st_mtime_ns, info.st_ctime_ns):
            changed()

    hash_ = hashlib.sha256()
    size = 0
    with source.open("rb") as stream, target.open("xb") as output:
        check(os.fstat(stream.fileno()))
        for data in iter(lambda: stream.read(64 * 1024), b""):
            size += len(data)
            if size > expected.st_size:
                changed()
            output.write(data)
            hash_.update(data)
        if size != expected.st_size:
            changed()
        check(os.fstat(stream.fileno()))
        check(source.stat())
    target.chmod(0o400)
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


_CASE_OUTCOME_FILES = {
    "artifact": "Delivery recorded for this case",
    "feedback": "User feedback on this case",
}


def case_outcome_files(files):
    """The recorded delivery and user feedback of the case being replayed, in recorded order, labelled for the evaluator only."""
    return [
        {**file, "description": ". ".join(filter(None, (_CASE_OUTCOME_FILES[file["role"]], file.get("description"))))}
        for file in files
        if file["role"] in _CASE_OUTCOME_FILES
    ]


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
    manifest, sources, summary = _inspect(
        manifest, config, None if input_bytes is None else len(input_bytes)
    )
    if summary["issues"]:
        first = summary["issues"][0]
        message = (f"material file exceeds {first['limit']} bytes: {first['name']}"
                   if first["reason"] == "file_too_large" else "material bundle exceeds max_bundle_bytes")
        raise MaterialError(message, summary["issues"])
    material_id = uid("material")
    directory = Path(root) / "materials" / material_id
    files = []
    try:
        directory.mkdir(parents=True, mode=0o700)
        for index, (ref, source, info) in enumerate(sources):
            target = directory / (str(index) + source.suffix.lower())
            files.append({**ref, "path": str(source), "locator": f"{material_id}/{index}",
                          "snapshot": str(target), **_copy_checked(source, target, info)})
            if ref.get("verify_json_as"):
                verified_json(target.read_bytes())
        if input_bytes is not None:
            target = directory / TASK_INPUT_FILENAME
            target.write_bytes(input_bytes)
            target.chmod(0o400)
            files.append({
                "path": str(target), "snapshot": str(target), "locator": f"{material_id}/{len(sources)}",
                "role": "input", "description": "Current user request",
                "sha256": digest(input_bytes), "size": len(input_bytes),
            })
        return {
            "id": material_id,
            "manifest": manifest.model_dump(),
            "files": files,
            "status": "ready",
            "name": Path(sources[0][0]["path"]).name if sources else TASK_INPUT_FILENAME,
        }
    except BaseException as exc:
        if directory.exists():
            shutil.rmtree(directory)
        if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
            raise MaterialError("insufficient space for material snapshot", [{"reason": "storage_full"}]) from exc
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


def _checked_bytes(file):
    data = Path(file["snapshot"]).read_bytes()
    if digest(data) != file["sha256"]:
        raise ValueError("evidence snapshot integrity check failed")
    return data


def read_snapshot_text(file):
    data = _checked_bytes(file)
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


def inline_replay_text(files, catalog, *, evaluating):
    """Share a single page budget across complete, authorized UTF-8 snapshots."""
    remaining = EVIDENCE_PAGE_CHARS
    for file, entry in zip(files, catalog, strict=True):
        if file["role"] != "input" and not (evaluating and file["role"] == "artifact"):
            continue
        if file.get("verify_json_as") or not 0 < file["size"] <= remaining:
            continue
        data = _checked_bytes(file)
        if b"\x00" in data:
            continue
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            continue  # Binary documents require the normal extraction tool.
        size = len(json.dumps(text, ensure_ascii=False).encode())
        if size <= remaining:
            entry["text"] = text
            remaining -= size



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
