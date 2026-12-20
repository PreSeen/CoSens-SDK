import hashlib
import io
import json
import os
import random
import sys
import tracemalloc
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from email import policy
from email.parser import BytesParser
from pathlib import Path
from threading import Barrier
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

import httpx
import pytest

from cosens.rsi import CloudRSIClient, Conflict, InvalidState, NotFound, RSIClient, cloud
from cosens.rsi.recipe_bootstrap import install_recipe_version_files
from cosens.rsi.recipe_file import read_recipe_file
from cosens.rsi.recipe_identity import PENDING
from cosens.rsi.recipe_package import build_recipe_package, read_published_recipe, read_recipe_package
from cosens.rsi.recipe_sync import upload_recipe

RECIPE = "recipe_official"
VERSION = "version_official"
NEXT_VERSION = "version_official_next"
MARKDOWN = "---\nname: Confirm balances\ndescription: Verify the balance\n---\n\nUse the published baseline.\n"


def _setup(tmp_path, monkeypatch, *, shared_headers=True, rsi_base_url=None, region=None):
    context = tmp_path / "context.txt"
    context.write_text("Check the balance.")
    payload = tmp_path / "payload"
    payload.mkdir()
    (payload / "RECIPE.md").write_text(MARKDOWN)
    (payload / "helpers").mkdir()
    (payload / "helpers" / "snippet.txt").write_text("supporting data")
    archive = build_recipe_package(payload)
    monkeypatch.setenv("COSENS_RSI_BASE_URL", "https://rsi.example/api/rsi")
    monkeypatch.setenv("COSENS_API_KEY", "fixture-cloud-api-key")
    options = {
        "auto_start": False,
        "rsi_base_url": rsi_base_url,
        **({"headers": {"Authorization": "Bearer fixture-cloud-token", "X-Auth-Type": "access_token"}} if shared_headers else {}),
    }
    client = RSIClient(
        data_dir=tmp_path / "local", model_id="local-model", api_key="fixture-model-key",
        base_url="https://model.example/v1", config=options, region=region,
    )
    request = {
        "evidence": {"context_path": str(context), "files": []},
        "idempotency_key": "current-task",
        "recipe_reference": {"recipe_id": RECIPE, "path": str(tmp_path / "caller-recipe-not-present.md")},
    }
    return client, request, archive


def _cloud(monkeypatch, archive, *, selected=VERSION, active=VERSION, published="published", sha256=None,
           authorization="Bearer fixture-cloud-token", metadata_barrier=None, host="rsi.example", mount="/api/rsi",
           content=None):
    calls = []
    signed = f"https://objects.example/{selected}.zip?signature=fixture"

    def send(request):
        calls.append((request.method, request.url.path, request.url.params.get("version")))
        if str(request.url) == signed:
            assert request.method == "GET"
            assert "Authorization" not in request.headers
            return httpx.Response(200, content=archive)
        assert request.headers["Authorization"] == authorization
        assert request.url.host == host
        if request.url.path == f"{mount}/recipes/{RECIPE}/versions/{selected}/download-url":
            assert request.method == "POST"
            return httpx.Response(200, json={"url": signed})
        if request.method == "POST":
            assert request.url.path == f"{mount}/recipes_upsert"
            message = BytesParser(policy=policy.default).parsebytes(
                f"Content-Type: {request.headers['Content-Type']}\r\n\r\n".encode() + request.content
            )
            fields = {
                part.get_param("name", header="content-disposition"): part.get_payload(decode=True)
                for part in message.iter_parts()
            }
            assert fields["recipe_id"] == RECIPE.encode()
            return httpx.Response(200, json={"recipe_id": RECIPE, "recipe_version_id": NEXT_VERSION})
        if request.url.path == f"{mount}/recipes/{RECIPE}":
            if metadata_barrier is not None:
                metadata_barrier.wait(timeout=5)
            return httpx.Response(200, json={
                "id": RECIPE,
                "active_version_id": active,
                "selected_version": {
                    "id": selected, "object_id": RECIPE, "publication_state": published,
                    "package_sha256": sha256 or hashlib.sha256(archive).hexdigest(),
                    **({} if content is None else {"content": content}),
                },
            })
        pytest.fail(f"Unexpected Recipe request: {request.method} {request.url.path}")

    transport = httpx.MockTransport(send)
    monkeypatch.setattr(cloud, "CloudRSIClient", lambda **kw: CloudRSIClient(transport=transport, **kw))
    return calls


@pytest.mark.parametrize(("region", "rsi_base_url", "host"), [
    ("CN", None, "friday-rsi-cn.stardust-ai.com"),
    ("CN-dev", None, "friday-memeory-dev.rosettalab.top"),
    ("US", None, "rsi.cosens.ai"),
    ("CN", "https://rsi.example/", "rsi.example"),
])
def test_bootstrap_pins_official_package_and_next_upload_keeps_recipe_id(
    tmp_path, monkeypatch, region, rsi_base_url, host,
):
    client, request, archive = _setup(tmp_path, monkeypatch, rsi_base_url=rsi_base_url, region=region)
    monkeypatch.setenv("COSENS_RSI_BASE_URL", "https://ignored.example/api")
    calls = _cloud(monkeypatch, archive, host=host, mount="/api/rsi")
    created = client.execution_create(**request)
    assert created["recipe_id"] == RECIPE
    assert [(method, selector) for method, _, selector in calls] == [("GET", "active"), ("POST", None), ("GET", None)]
    store = client._queue.store
    saved = store.get(created["id"], "execution")
    assert saved["base_recipe_version_id"] == saved["publication_base_version_id"] == VERSION
    base = client.recipe_get(RECIPE, version=VERSION)
    assert base["active_version_id"] == VERSION
    assert base["selected_version"]["content"]["instructions"] == "Use the published baseline.\n"
    directory = client.data_dir / base["storage_path"] / VERSION
    assert (directory / "helpers" / "snippet.txt").read_text() == "supporting data"
    assert Path(next(file["path"] for file in created["evidence"] if file["role"] == "recipe")).read_text() == MARKDOWN
    assert client.execution_create(**request)["id"] == created["id"]
    with closing(cloud.CloudRSIClient(
        region=region, _gateway_url=rsi_base_url, _shared_headers=client._upload_headers,
    )) as service:
        with pytest.raises(InvalidState, match="already published"):
            upload_recipe(store, service, "already-published.zip", archive, RECIPE, VERSION, None)

    with monkeypatch.context() as missing_endpoint:
        missing_endpoint.delenv("COSENS_RSI_BASE_URL")
        offline_client = RSIClient(
            data_dir=client.data_dir, model_id="local-model", api_key="fixture-model-key",
            base_url="https://model.example/v1", config={"auto_start": False},
        )
        offline = offline_client.execution_create(**{**request, "idempotency_key": "another-task"})
        offline_client.execution_cancel(offline["id"])
    assert store.get(offline["id"], "execution")["base_recipe_version_id"] == VERSION
    assert len(calls) == 3

    execution_id, fence = store.claim("test-worker", 60, 1, execution_id=created["id"])
    candidate = store.publish_candidate(
        execution_id, "test-worker", fence, 1, content=base["selected_version"]["content"],
        recipe_id=RECIPE, base_id=VERSION, operation_key="updated-candidate",
    )
    running = client.task_get(execution_id)
    assert running["recipe_id"] == RECIPE
    assert running["recipe_version_id"] is None
    assert running["recipe_zip_path"] is None
    store.complete(
        execution_id, "test-worker", fence, {
            "input_revision": 1, "recipe_id": RECIPE, "version_id": candidate["id"],
            "test": {"status": "passed", "score": 1}, "rubrics_version_id": "version_rubrics",
            "learning_decision": "promote",
        }, freeze_task_artifact=True, include_score=True,
    )
    publisher = RSIClient(
        data_dir=client.data_dir, region=region,
        config={"rsi_base_url": rsi_base_url, "headers": client._upload_headers},
    )
    assert publisher.recipes_upsert(execution_id, idempotency_key="publish-update") == {
        "recipe_id": RECIPE, "recipe_version_id": NEXT_VERSION,
    }

    assert client.task_get(execution_id)["recipe_version_id"] == NEXT_VERSION
    reopened = client.execution_create(**{
        **request, "idempotency_key": "cached-explicit", "recipe_reference": {
            **request["recipe_reference"], "recipe_version_id": VERSION,
        },
    })
    assert store.get(reopened["id"], "execution")["base_recipe_version_id"] == VERSION
    assert len(calls) == 4


def test_bootstrap_pinned_selection_requires_current_published_version(tmp_path, monkeypatch):
    client, request, archive = _setup(tmp_path, monkeypatch, shared_headers=False)
    calls = _cloud(monkeypatch, archive, active=NEXT_VERSION, authorization="Bearer fixture-cloud-api-key")
    request["recipe_reference"]["recipe_version_id"] = VERSION
    with pytest.raises(Conflict, match="no longer active"):
        client.execution_create(**request)
    assert calls == [("GET", f"/api/rsi/recipes/{RECIPE}", VERSION)]
    assert client.task_list() == []
    assert client.recipe_list() == []

    calls = _cloud(monkeypatch, archive, authorization="Bearer fixture-cloud-api-key")
    created = client.execution_create(**request)
    assert calls[0][2] == VERSION
    assert client._queue.store.get(created["id"], "execution")["base_recipe_version_id"] == VERSION


def test_concurrent_bootstrap_reuses_installed_version_and_submission(tmp_path, monkeypatch):
    client, request, archive = _setup(tmp_path, monkeypatch)
    _cloud(monkeypatch, archive, metadata_barrier=Barrier(2))
    with ThreadPoolExecutor(max_workers=2) as executor:
        first = executor.submit(client.execution_create, **request)
        second = executor.submit(client.execution_create, **request)
        assert first.result(timeout=10)["id"] == second.result(timeout=10)["id"]

    assert len(client.task_list()) == 1
    assert client.recipe_get(RECIPE)["active_version_id"] == VERSION
    with client._queue.store.connect() as conn:
        assert conn.execute("SELECT id FROM versions").fetchall()[0]["id"] == VERSION
        assert conn.execute("SELECT COUNT(*) FROM versions").fetchone()[0] == 1


def test_bootstrap_does_not_install_missing_version_during_same_recipe_upload(tmp_path, monkeypatch):
    client, request, archive = _setup(tmp_path, monkeypatch)
    _cloud(monkeypatch, archive)
    initial = client.execution_create(**request)
    store = client._queue.store
    with store.transaction() as conn:
        store.remember(conn, PENDING, RECIPE, {"cloud_recipe_id": RECIPE}, {})

    _cloud(monkeypatch, archive, selected=NEXT_VERSION, active=NEXT_VERSION)
    with pytest.raises(Conflict, match="cloud Recipe target is reserved"):
        client.execution_create(**{
            **request,
            "idempotency_key": "pinned-next",
            "recipe_reference": {**request["recipe_reference"], "recipe_version_id": NEXT_VERSION},
        })

    assert [row["task_id"] for row in client.task_list()] == [initial["id"]]
    assert client.recipe_get(RECIPE)["active_version_id"] == VERSION
    with pytest.raises(NotFound):
        client.recipe_get(RECIPE, version=NEXT_VERSION)


def test_explicitly_pinned_approved_local_version_remains_usable_after_archival(tmp_path, monkeypatch):
    client, request, _ = _setup(tmp_path, monkeypatch)
    path = tmp_path / "payload" / "RECIPE.md"
    recipe = client._queue.recipe_insert(*read_recipe_file(path))
    recipe_id, version_id = recipe["id"], recipe["active_version_id"]
    request["recipe_reference"] = {"path": str(path), "recipe_id": recipe_id, "recipe_version_id": version_id}
    monkeypatch.setattr(cloud, "CloudRSIClient", lambda **_: pytest.fail("unexpected cloud request"))
    original = client.execution_create(**request)
    store = client._queue.store
    execution_id, fence = store.claim("test-worker", 60, 1, execution_id=original["id"])
    store.complete(execution_id, "test-worker", fence, {
        "input_revision": 1, "recipe_id": recipe_id, "version_id": version_id,
        "test": {"status": "passed"}, "rubrics_version_id": "version_rubrics",
        "learning_decision": "promote",
    })
    with store.transaction() as conn:
        current = store.get_in(conn, recipe_id, "recipe")
        new = store.append_version(conn, current, recipe["selected_version"]["content"])
        assert store.publish_recipe_version(conn, recipe_id, new["id"])

    execution = client.execution_create(**{**request, "idempotency_key": "historical-local"})
    assert store.get(execution["id"], "execution")["base_recipe_version_id"] == version_id
    assert client.recipe_get(recipe_id)["active_version_id"] == new["id"]


@pytest.mark.parametrize(("options", "error", "message", "calls"), [
    ({"sha256": "0" * 64}, Conflict, "SHA-256", 3),
    ({"published": "staged"}, InvalidState, "verified published ZIP", 1),
])
def test_invalid_cloud_version_leaves_no_local_task_or_recipe(tmp_path, monkeypatch, options, error, message, calls):
    client, request, archive = _setup(tmp_path, monkeypatch)
    seen = _cloud(monkeypatch, archive, **options)
    with pytest.raises(error, match=message):
        client.execution_create(**request)
    assert len(seen) == calls
    assert client.task_list() == []
    assert client.recipe_list() == []
    assert not (client.data_dir / "recipes" / RECIPE / VERSION).exists()


def test_explicit_recipe_version_is_local_only_and_requires_recipe_id(tmp_path, monkeypatch):
    client, request, archive = _setup(tmp_path, monkeypatch)
    request["recipe_reference"]["recipe_version_id"] = VERSION
    with pytest.raises(ValueError, match="requires local mode"):
        CloudRSIClient().execution_create(**request)
    del request["recipe_reference"]["recipe_id"]
    with pytest.raises(ValueError, match="requires recipe_id"):
        client.execution_create(**request)


def test_missing_local_recipe_without_cosens_credentials_keeps_not_found(tmp_path, monkeypatch):
    client, request, _ = _setup(tmp_path, monkeypatch, shared_headers=False)
    monkeypatch.delenv("COSENS_API_KEY")
    monkeypatch.setattr(cloud, "CloudRSIClient", lambda **_: pytest.fail("unexpected cloud request"))

    with pytest.raises(NotFound, match="recipe not found locally; configure CoSens credentials"):
        client.execution_create(**request)

    assert client.task_list() == []


def test_missing_local_recipe_requires_rsi_gateway(tmp_path, monkeypatch):
    client, request, _ = _setup(tmp_path, monkeypatch, shared_headers=False)
    monkeypatch.delenv("COSENS_API_KEY")
    monkeypatch.delenv("COSENS_RSI_BASE_URL")
    monkeypatch.setattr(cloud, "CloudRSIClient", lambda **_: pytest.fail("unexpected cloud request"))

    with pytest.raises(ValueError, match=r"config\.rsi_base_url, region, or COSENS_RSI_BASE_URL"):
        client.execution_create(**request)
    assert client.task_list() == []


def _zip(files, compression=ZIP_STORED):
    output = io.BytesIO()
    with ZipFile(output, "w", compression) as archive:
        for path, content in files.items():
            archive.writestr(path, content)
    return output.getvalue()


def _described_bundle(files, twice=None, **overrides):
    entries = [
        {
            "id": "recipe" if path == "RECIPE.md" else "helper", "path": path,
            "role": "recipe" if path == "RECIPE.md" else "script",
            "mime_type": "text/markdown" if path == "RECIPE.md" else "text/x-python",
            "size_bytes": len(content), "sha256": "sha256:" + hashlib.sha256(content).hexdigest(),
            **(overrides if path != "RECIPE.md" else {}),
        }
        for path, content in files.items()
    ]
    manifest = {"artifact_format": "friday-recipe-bundle-v1", "bundle_schema_version": 1,
                "entrypoint": "RECIPE.md", "entries": entries}
    text = json.dumps(manifest)
    if twice:
        text = text.replace(f'"{twice}":', f'"{twice}": 0, "{twice}":', 1)
    return _zip({**files, "manifest.json": text})


ENTRY = MARKDOWN.encode()
ORIGINALS = {
    "markdown": (ENTRY, {"RECIPE.md": ENTRY}),
    "markdown-with-bom": (b"\xef\xbb\xbf" + ENTRY, {"RECIPE.md": b"\xef\xbb\xbf" + ENTRY}),
    "zip-without-manifest": (
        _zip({"RECIPE.md": ENTRY, "notes.txt": b"kept"}), {"RECIPE.md": ENTRY, "notes.txt": b"kept"}),
    "zip-in-one-directory": (
        _zip({"review/RECIPE.md": ENTRY, "review/helpers/notes.txt": b"kept"}),
        {"RECIPE.md": ENTRY, "helpers/notes.txt": b"kept"}),
    "described-bundle": (
        _described_bundle({"RECIPE.md": ENTRY, "scripts/check.py": b"print(1)\n"}),
        {"RECIPE.md": ENTRY, "scripts/check.py": b"print(1)\n"}),
}


def _with_leading_data(files):
    stream = io.BytesIO(b"#!/bin/sh\n")
    stream.seek(0, io.SEEK_END)
    with ZipFile(stream, "a") as archive:
        for path, content in files.items():
            archive.writestr(path, content)
    return stream.getvalue()


ORIGINALS["zip-with-leading-data"] = (
    _with_leading_data({"RECIPE.md": ENTRY, "manifest.json": json.dumps(
        {"entrypoint": "RECIPE.md", "files": ["RECIPE.md"]})}),
    {"RECIPE.md": ENTRY})


ORIGINALS["zip-behind-bytes-its-offsets-ignore"] = (
    b"#!/bin/sh\n" + _zip({"RECIPE.md": ENTRY, "notes.txt": b"kept"}), {"RECIPE.md": ENTRY, "notes.txt": b"kept"})


def test_paths_too_deep_to_install_are_refused_before_their_directories_are_listed():
    archive = _zip({"RECIPE.md": ENTRY, **{"a/" * 5000 + str(index): b"" for index in range(200)}})
    tracemalloc.start()
    try:
        with pytest.raises(ValueError, match="path is too long"):
            read_published_recipe(archive)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert peak < 50 << 20


@pytest.mark.parametrize("path", ["a" * 256, "\u00e9" * 128, "/".join("a" * 33), "/".join(["a" * 255] * 5)])
def test_a_path_the_device_cannot_hold_is_refused_and_nothing_is_created(tmp_path, monkeypatch, path):
    client, request, _ = _setup(tmp_path, monkeypatch)
    _cloud(monkeypatch, _zip({"RECIPE.md": ENTRY, path: b""}))
    with pytest.raises(ValueError, match="path is too long"):
        client.execution_create(**request)
    assert client.execution_list() == [] and client.recipe_list() == []
    assert not [item for item in client.data_dir.rglob("*") if item.name.startswith(("recipe-bootstrap-", VERSION))]


def _long_resource(size):
    parts = []
    while size > 255:
        length = min(255, size - 2)
        parts.append("c" * length)
        size -= length + 1
    return "/".join([*parts, "d" * size])


def _install_budget(root):
    if sys.platform != "darwin":
        return 1024
    directory = root / "recipes" / RECIPE / VERSION
    return 1023 - len(os.fsencode(directory)) - 1


def test_the_longest_paths_allowed_install(tmp_path, monkeypatch):
    client, request, _ = _setup(tmp_path, monkeypatch)
    files = {"RECIPE.md": ENTRY, "a" * 255: b"1", "é" * 127: b"2", "/".join("b" * 32): b"3",
             _long_resource(_install_budget(client.data_dir)): b"4"}
    _cloud(monkeypatch, _zip(files))
    client.execution_create(**request)
    recipe = client.recipe_get(RECIPE, version=VERSION)
    assert _installed(client.data_dir / recipe["storage_path"] / VERSION) == files


def test_archive_limit_and_device_overflow_are_distinct(tmp_path, monkeypatch):
    longest = _long_resource(1024)
    assert longest in read_published_recipe(_zip({"RECIPE.md": ENTRY, longest: b"x"}))
    client, request, _ = _setup(tmp_path, monkeypatch)
    overflow = _long_resource(_install_budget(client.data_dir) + 1)
    _cloud(monkeypatch, _zip({"RECIPE.md": ENTRY, overflow: b"x"}))
    with pytest.raises(ValueError, match="path is too long"):
        client.execution_create(**request)
    assert client.execution_list() == [] and client.recipe_list() == []
    assert not [item for item in client.data_dir.rglob("*") if item.name.startswith(("recipe-bootstrap-", VERSION))]


def test_bootstrap_installs_a_stored_package_just_under_the_zip_limit(tmp_path, monkeypatch):
    # These bytes do not compress, so packaging them again would exceed 8 MiB. What was published still installs.
    files = {"RECIPE.md": ENTRY, "data/a": random.Random(1).randbytes((4 << 20) - 300),
             "data/b": random.Random(2).randbytes((4 << 20) - 300 - len(ENTRY))}
    manifest = json.dumps({"entrypoint": "RECIPE.md", "files": sorted(files)})
    client, request, _ = _setup(tmp_path, monkeypatch)
    _cloud(monkeypatch, _zip({**files, "manifest.json": manifest}))
    client.execution_create(**request)
    recipe = client.recipe_get(RECIPE, version=VERSION)
    directory = client.data_dir / recipe["storage_path"] / VERSION
    assert _installed(directory) == files
    # The Task ZIP made from these files stores what compression would only make larger.
    package = build_recipe_package(directory)
    assert len(package) <= 8 << 20
    assert read_recipe_package(package) == files


def test_a_package_that_fits_compressed_is_built_as_before(tmp_path):
    (tmp_path / "RECIPE.md").write_bytes(ENTRY)
    (tmp_path / "empty").write_bytes(b"")
    with ZipFile(io.BytesIO(build_recipe_package(tmp_path))) as archive:
        assert {entry.compress_type for entry in archive.infolist()} == {ZIP_DEFLATED}


def _installed(directory):
    return {path.relative_to(directory).as_posix(): path.read_bytes()
            for path in directory.rglob("*") if path.is_file()}


@pytest.mark.parametrize("kind", ORIGINALS)
def test_bootstrap_installs_published_originals_byte_for_byte(tmp_path, monkeypatch, kind):
    archive, expected = ORIGINALS[kind]
    client, request, _ = _setup(tmp_path, monkeypatch)
    _cloud(monkeypatch, archive)
    client.execution_create(**request)
    store = client._queue.store
    recipe = client.recipe_get(RECIPE, version=VERSION)
    directory = client.data_dir / recipe["storage_path"] / VERSION
    assert _installed(directory) == expected
    # Installing over the same files again accepts the same original.
    with store.connect() as conn:
        saved = store.get_in(conn, RECIPE, "recipe")
    assert install_recipe_version_files(store, saved, VERSION, archive) == directory
    # The next version made from this base is a package of its own and uploads as one.
    assert read_recipe_package(build_recipe_package(directory)) == expected


BODY = b"# Month end\n\nCheck the ledger.\n"
CATALOG = {"name": 'Month "end": \u00fcber', "description": "Close the month\nbefore reporting", "instructions": "x"}
HEADER = ('---\nname: "Month \\"end\\": \u00fcber"\ndescription: "Close the month\\nbefore reporting"\n---\n\n').encode()
PARTIAL = b"---\nname: Only a name\n---\n\nCheck the ledger.\n"
HEADERLESS = {
    "markdown": (BODY, {"RECIPE.md": HEADER + BODY}),
    "markdown-with-bom": (b"\xef\xbb\xbf" + BODY, {"RECIPE.md": HEADER + BODY}),
    "header-without-description": (PARTIAL, {"RECIPE.md": HEADER + PARTIAL}),
    "zip-without-manifest": (
        _zip({"RECIPE.md": BODY, "notes.txt": b"kept"}), {"RECIPE.md": HEADER + BODY, "notes.txt": b"kept"}),
    "zip-in-one-directory": (_zip({"review/RECIPE.md": BODY}), {"RECIPE.md": HEADER + BODY}),
}


@pytest.mark.parametrize("kind", HEADERLESS)
def test_an_original_without_a_header_gets_one_from_the_catalog_in_the_installed_copy(tmp_path, monkeypatch, kind):
    archive, expected = HEADERLESS[kind]
    client, request, _ = _setup(tmp_path, monkeypatch)
    _cloud(monkeypatch, archive, content=CATALOG)
    created = client.execution_create(**request)
    recipe = client.recipe_get(RECIPE, version=VERSION)
    directory = client.data_dir / recipe["storage_path"] / VERSION
    assert _installed(directory) == expected
    assert recipe["selected_version"]["content"]["name"] == CATALOG["name"]
    assert recipe["selected_version"]["content"]["description"] == CATALOG["description"]
    # The digest recorded for the base is the one of the original, and the installed copy is found again.
    store = client._queue.store
    assert recipe["selected_version"]["provenance"]["package_sha256"] == hashlib.sha256(archive).hexdigest()
    assert client.execution_create(**{**request, "idempotency_key": "again"})["id"] != created["id"]
    with store.connect() as conn:
        saved = store.get_in(conn, RECIPE, "recipe")
    assert install_recipe_version_files(
        store, saved, VERSION, archive, display=(CATALOG["name"], CATALOG["description"])) == directory
    assert read_recipe_package(build_recipe_package(directory)) == expected


def test_a_header_the_catalog_cannot_fill_takes_the_cloud_defaults(tmp_path, monkeypatch):
    client, request, _ = _setup(tmp_path, monkeypatch)
    _cloud(monkeypatch, BODY)
    client.execution_create(**request)
    recipe = client.recipe_get(RECIPE, version=VERSION)
    assert _installed(client.data_dir / recipe["storage_path"] / VERSION) == {
        "RECIPE.md": b'---\nname: "Recipe"\ndescription: "Imported Recipe"\n---\n\n' + BODY}


def test_a_header_that_would_not_fit_the_entrypoint_is_refused(tmp_path, monkeypatch):
    client, request, _ = _setup(tmp_path, monkeypatch)
    _cloud(monkeypatch, b"x" * (4 << 20), content=CATALOG)
    with pytest.raises(ValueError, match="exceeds"):
        client.execution_create(**request)
    assert client.execution_list() == [] and client.recipe_list() == []


@pytest.mark.parametrize(("archive", "reason"), [
    # A package that carries a manifest.json is held to its own RECIPE.md, as in the cloud.
    (_zip({"RECIPE.md": BODY, "manifest.json": json.dumps({"entrypoint": "RECIPE.md", "files": ["RECIPE.md"]})}),
     "frontmatter"),
    (_described_bundle({"RECIPE.md": BODY}), "frontmatter"),
    (b"\xff\xfe not text", "UTF-8"),
    (_zip({"review/RECIPE.md": ENTRY, "other/notes.txt": b""}), "RECIPE.md"),
    (_described_bundle({"RECIPE.md": ENTRY, "scripts/check.py": b"print(1)\n"}, sha256="sha256:" + "0" * 64),
     "manifest.json"),
    # The installed folder must stay readable: its next package adds its own manifest.json and counts it.
    (_zip({"RECIPE.md": ENTRY, "Manifest.json": "{}"}), "conflicting paths"),
    (_zip({"review/RECIPE.md": ENTRY, "review/manifest.json": "{}"}), "conflicting paths"),
    (_zip({"RECIPE.md": ENTRY, **{f"notes/{index}.txt": b"" for index in range(255)}}), "256 entries"),
    (_zip({"RECIPE.md": ENTRY, "Docs/one.txt": b"", "docs/two.txt": b""}), "conflicting paths"),
    # Exactly 32 MiB unpacked: no room is left for the manifest.json of the next package.
    (_zip({"RECIPE.md": ENTRY, **{f"data/{index}": bytes(4 << 20) for index in range(7)},
           "data/rest": bytes((4 << 20) - len(ENTRY))}, ZIP_DEFLATED), "unpacked contents exceed"),
    (_described_bundle({"RECIPE.md": ENTRY, "scripts/check.py": b"print(1)\n"}, twice="size_bytes"),
     "manifest.json"),
])
def test_bootstrap_refuses_originals_it_would_have_to_rewrite_or_cannot_check(tmp_path, monkeypatch, archive, reason):
    client, request, _ = _setup(tmp_path, monkeypatch)
    _cloud(monkeypatch, archive)
    with pytest.raises(ValueError, match=reason):
        client.execution_create(**request)
    assert client.execution_list() == [] and client.recipe_list() == []
