"""Cloud mode: RSIClient() talks to the CoSens service with the same atoms."""

import base64
import json
from contextlib import closing
from email import policy
from email.parser import BytesParser
from zipfile import ZipFile

import httpx
import pytest

from cosens.rsi import CloudRSIClient, Conflict, InvalidState, NotFound, RSIClient, RSIError


@pytest.fixture(autouse=True)
def rsi_gateway(monkeypatch):
    monkeypatch.setenv("COSENS_RSI_BASE_URL", "https://rsi.example/api/rsi")


def recording(responses=None):
    seen = []

    def handler(request):
        body = json.loads(request.content) if request.content else None
        seen.append({"method": request.method, "path": request.url.raw_path.decode().split("?")[0], "params": dict(request.url.params), "headers": request.headers, "body": body})
        status, payload = (responses or {}).get((request.method, request.url.raw_path.decode().split("?")[0]), (200, {"ok": True}))
        return httpx.Response(status, json=payload)

    return httpx.MockTransport(handler), seen


def test_default_is_cloud_and_data_dir_selects_local(tmp_path, monkeypatch):
    monkeypatch.setenv("COSENS_API_KEY", "k")
    monkeypatch.setenv("COSENS_RSI_BASE_URL", "https://rsi.example/api/rsi")
    assert isinstance(RSIClient(), CloudRSIClient)
    local = RSIClient(data_dir=tmp_path, config=None)
    assert local.mode == "local"
    with pytest.raises(ValueError):
        RSIClient(mode="cloud", data_dir=tmp_path)
    monkeypatch.delenv("COSENS_API_KEY")
    with pytest.raises(ValueError, match="COSENS_API_KEY"):
        RSIClient()


def test_cloud_api_requires_gateway_and_normalizes_configured_prefix(monkeypatch):
    urls = []

    def handle(request):
        urls.append(str(request.url))
        if request.url.path.endswith("/download-url"):
            return httpx.Response(200, json={"url": "https://objects.example/recipe.zip?signature=value"})
        return httpx.Response(200, json={})

    def client():
        return CloudRSIClient(api_key="k", transport=httpx.MockTransport(handle))

    monkeypatch.delenv("COSENS_RSI_BASE_URL", raising=False)
    with pytest.raises(ValueError, match="region or COSENS_RSI_BASE_URL"):
        client()
    for gateway in (
        "https://direct.example", "https://direct.example/", "https://stage.example/api/",
        "https://stage.example/api/v1/", "https://stage.example/mounted/v1/",
    ):
        monkeypatch.setenv("COSENS_RSI_BASE_URL", gateway)
        with closing(client()) as service:
            service.execution_get("run")
    monkeypatch.setenv("COSENS_RSI_BASE_URL", "https://stage.example/mounted/api/rsi/")
    with closing(client()) as service:
        service.recipe_download("recipe_1", recipe_version_id="version_1")
    for marker in ("?", "#"):
        monkeypatch.setenv("COSENS_RSI_BASE_URL", f"https://stage.example/api{marker}")
        with pytest.raises(ValueError, match="COSENS_RSI_BASE_URL"):
            client()
    assert urls == [
        "https://direct.example/api/rsi/executions/run",
        "https://direct.example/api/rsi/executions/run",
        "https://stage.example/api/api/rsi/executions/run",
        "https://stage.example/api/v1/api/rsi/executions/run",
        "https://stage.example/mounted/v1/api/rsi/executions/run",
        "https://stage.example/mounted/api/rsi/recipes/recipe_1/versions/version_1/download-url",
    ]


@pytest.mark.parametrize(("region", "gateway"), [
    ("CN", "https://friday-rsi-cn.stardust-ai.com"),
    ("CN-dev", "https://friday-memeory-dev.rosettalab.top"),
    ("US", "https://rsi.cosens.ai"),
    ("US-dev", "https://rsi-dev.cosens.ai"),
])
def test_cloud_regions_override_environment_and_reject_old_gateway_option(tmp_path, monkeypatch, region, gateway):
    urls = []

    def handle(request):
        urls.append(str(request.url))
        return httpx.Response(200, json={})

    transport = httpx.MockTransport(handle)
    monkeypatch.setattr(
        "cosens.rsi.cloud.CloudRSIClient", lambda **options: CloudRSIClient(transport=transport, **options),
    )
    with closing(RSIClient(api_key="k", region=region)) as client:
        client.execution_get("run")
    with closing(CloudRSIClient(api_key="k", region=region, transport=transport)) as client:
        client.execution_get("run")
    assert urls == [f"{gateway}/api/rsi/executions/run"] * 2
    for invalid_region in ("EU", "CN-DEV", "cn-dev"):
        with pytest.raises(ValueError, match="region must be 'CN', 'CN-dev', 'US', or 'US-dev'"):
            RSIClient(api_key="k", region=invalid_region)
    with pytest.raises(ValueError, match="region must be 'CN', 'CN-dev', 'US', or 'US-dev'"):
        RSIClient(data_dir=tmp_path, region="EU", config={"rsi_base_url": "https://rsi.example"})
    with pytest.raises(ValueError, match="region.*base_url"):
        RSIClient(api_key="k", base_url="https://old.example")
    with pytest.raises(TypeError, match="base_url"):
        CloudRSIClient(api_key="k", base_url="https://old.example")


@pytest.mark.parametrize("input_text", [None, "  按区域汇总。\n输出 weekly.csv。\n"])
@pytest.mark.parametrize("mode", ["required", "unattended"])
def test_create_uploads_only_declared_evidence(tmp_path, input_text, mode):
    (tmp_path / "context.txt").write_text("[user] weekly report")
    (tmp_path / "sales.csv").write_text("region,amount\n")
    (tmp_path / "chart.png").write_bytes(b"\x89PNG\x00\xff")
    (tmp_path / "RECIPE.md").write_text("Group sales by region.")
    (tmp_path / "unrelated.txt").write_text("stays local")
    transport, seen = recording()
    client = CloudRSIClient(api_key="k", transport=transport)
    client.execution_create(
        evidence={
            "context_path": str(tmp_path / "context.txt"),
            "files": [
                {"path": str(tmp_path / "sales.csv"), "role": "input"},
                {"path": str(tmp_path / "chart.png"), "role": "artifact"},
            ],
            **({"input_text": input_text} if input_text is not None else {}),
        },
        idempotency_key="delivery-1",
        clarification_mode=mode,
        recipe_reference={"path": str(tmp_path / "RECIPE.md"), "recipe_id": "recipe_1"},
    )
    request = seen[0]
    assert (request["method"], request["path"]) == ("POST", "/api/rsi/executions")
    assert request["headers"]["authorization"] == "Bearer k"
    assert request["headers"]["user-agent"].startswith("cosens-sdk-python/")
    body = request["body"]
    assert body["idempotency_key"] == "delivery-1"
    assert "experience_mode" not in body
    assert body.get("clarification_mode") == ("unattended" if mode == "unattended" else None)
    assert body["context"] == {"name": "context.txt", "content": "[user] weekly report", "encoding": "utf-8"}
    expected_names = ["sales.csv", "chart.png", "RECIPE.md"]
    if input_text is not None:
        expected_names.append("task-input.txt")
        assert body["files"][3] == {
            "name": "task-input.txt",
            "content": input_text,
            "encoding": "utf-8",
            "role": "input",
        }
    assert [f["name"] for f in body["files"]] == expected_names
    assert body["files"][1]["encoding"] == "base64"
    assert base64.b64decode(body["files"][1]["content"]) == b"\x89PNG\x00\xff"
    assert body["files"][2] == {
        "name": "RECIPE.md",
        "content": "Group sales by region.",
        "encoding": "utf-8",
        "role": "recipe",
        "recipe_id": "recipe_1",
    }
    assert "recipe_reference" not in body
    assert "input_text" not in body
    assert "stays local" not in json.dumps(body)


@pytest.mark.parametrize("input_text", [None, 42, "", " \t\n", "a\x00b"])
def test_create_rejects_invalid_input_text_before_upload(tmp_path, input_text):
    transport, seen = recording()
    client = CloudRSIClient(api_key="k", transport=transport)
    evidence = {"context_path": str(tmp_path / "context.txt"), "input_text": input_text}
    with pytest.raises(ValueError, match="input_text"):
        client.execution_create(evidence=evidence, idempotency_key="delivery-1")
    assert seen == []


@pytest.mark.parametrize("input_text", [None, "Summarize by region."])
def test_append_rejects_input_text_before_upload(tmp_path, input_text):
    transport, seen = recording()
    client = CloudRSIClient(api_key="k", transport=transport)
    evidence = {"context_path": str(tmp_path / "context.txt"), "input_text": input_text}
    with pytest.raises(ValueError, match="input_text requires execution_create"):
        client.execution_append_evidence("e1", evidence=evidence)
    assert seen == []


def test_reads_and_queries_map_to_routes():
    rubric = {"id": "rubrics_1", "selected_version": {"id": "b1", "object_id": "rubrics_1"}}
    transport, seen = recording({
        ("GET", "/api/rsi/recipes"): (200, [{"recipe_id": "r1", "status": "active"}]),
        ("GET", "/api/rsi/recipes/r1/versions/v1/rubrics"): (200, rubric),
    })
    client = CloudRSIClient(api_key="k", transport=transport)
    client.execution_get("e/1")
    client.execution_list(query={"execution_ids": ["a", "b"]})
    assert client.recipe_list() == [{"recipe_id": "r1"}]
    client.recipe_get("r1", version="active")
    assert client.rubrics_get("r1", recipe_version_id="v1") == rubric
    assert not hasattr(client, "rubrics_list")
    client.recipe_version_set_archived("r1", version_id="v1", archived=True)
    client.recipe_set_archived("r1", archived=True)
    client.execution_clarification_answer("e1", question_id="q", question_revision=1, answer=["opt"])
    client.recipe_test(execution_id="e1", recipe_id="r1", version_id="v1", rubrics_version_id="b1")
    assert [(s["method"], s["path"]) for s in seen] == [
        ("GET", "/api/rsi/executions/e%2F1"),
        ("GET", "/api/rsi/executions"),
        ("GET", "/api/rsi/recipes"),
        ("GET", "/api/rsi/recipes/r1"),
        ("GET", "/api/rsi/recipes/r1/versions/v1/rubrics"),
        ("PUT", "/api/rsi/recipes/r1/versions/v1/archived"),
        ("PUT", "/api/rsi/recipes/r1/archived"),
        ("POST", "/api/rsi/executions/e1/clarifications"),
        ("POST", "/api/rsi/executions/e1/recipe-tests"),
    ]
    assert seen[1]["params"] == {"execution_ids": "a,b"}
    assert seen[3]["params"] == {"version": "active"}
    assert seen[4]["params"] == {}
    assert client.execution_list(query={"execution_ids": []}) == []
    assert client.recover() == {"started": 0}
    assert client.recover(recipe_id="r1") == {"started": 0}
    assert not hasattr(client, "recipe_retry")
    with pytest.raises(InvalidState, match="requires local mode"):
        client.recover(recipe_id="r1", retry_key="retry")


def test_service_errors_keep_their_codes():
    transport, _ = recording(
        {
            ("GET", "/api/rsi/executions/missing"): (404, {"error": {"code": "not_found", "message": "not found"}}),
            ("POST", "/api/rsi/executions/e1/cancel"): (409, {"error": {"code": "conflict", "message": "done"}}),
            ("GET", "/api/rsi/recipes/bad"): (422, {"error": {"code": "invalid_request", "message": "bad version"}}),
        }
    )
    client = CloudRSIClient(api_key="k", transport=transport)
    with pytest.raises(NotFound):
        client.execution_get("missing")
    with pytest.raises(Conflict):
        client.execution_cancel("e1")
    with pytest.raises(ValueError, match="bad version"):
        client.recipe_get("bad", version="x")


def test_uploads_over_the_gateway_limit_fail_before_sending(tmp_path):
    (tmp_path / "context.txt").write_text("c")
    (tmp_path / "big.bin").write_bytes(b"\xff" * (8 * 1024 * 1024))
    transport, seen = recording()
    client = CloudRSIClient(api_key="k", transport=transport)
    with pytest.raises(ValueError, match="10 MiB") as exc:
        client.execution_create(
            evidence={"context_path": str(tmp_path / "context.txt"), "files": [{"path": str(tmp_path / "big.bin"), "role": "input"}]},
            idempotency_key="k1",
        )
    assert exc.value.issues[0]["reason"] == "request_too_large"
    assert exc.value.issues[0]["actual"] > exc.value.issues[0]["limit"]
    assert seen == []


def test_virtual_user_is_instance_scoped_and_rejected_in_local_mode(tmp_path):
    transport, seen = recording()
    options = {"api_key": "k", "transport": transport}
    a = CloudRSIClient(**options, virtual_user_id="vu_a")
    b = CloudRSIClient(**options, virtual_user_id="vu_b")
    ordinary = CloudRSIClient(**options)
    a.execution_get("a")
    b.execution_get("b")
    ordinary.execution_get("c")
    assert [r["headers"].get("x-virtual-user-id") for r in seen] == ["vu_a", "vu_b", None]
    assert isinstance(RSIClient(api_key="k", virtual_user_id="vu_a"), CloudRSIClient)
    with pytest.raises(ValueError):
        RSIClient(data_dir=tmp_path, virtual_user_id="vu_a")


def test_recipe_insert_is_not_public_in_either_mode(tmp_path):
    assert not hasattr(RSIClient(data_dir=tmp_path), "recipe_insert")
    assert not hasattr(CloudRSIClient(api_key="k"), "recipe_insert")


def test_recipes_upsert_uploads_zip_from_path_and_file_uri(tmp_path):
    path = tmp_path / "weekly report.zip"
    with ZipFile(path, "w") as bundle:
        bundle.writestr("RECIPE.md", "---\nname: Report\ndescription: Weekly report\n---\nSummarize.\n")
        bundle.writestr("manifest.json", '{"entrypoint":"RECIPE.md","files":["RECIPE.md"]}')

    seen = []

    def handle(request):
        assert request.method == "POST"
        assert request.url.path == "/api/rsi/recipes_upsert"
        assert request.headers["authorization"] == "Bearer k"
        content_type = request.headers["content-type"]
        assert content_type.startswith("multipart/form-data; boundary=")
        message = BytesParser(policy=policy.default).parsebytes(
            f"Content-Type: {content_type}\r\n\r\n".encode("ascii") + request.content
        )
        parts = {part.get_param("name", header="content-disposition"): part for part in message.iter_parts()}
        file = parts.pop("file")
        assert file.get_filename() == "weekly report.zip"
        assert file.get_content_type() == "application/zip"
        assert file.get_payload(decode=True) == path.read_bytes()
        seen.append((parts.get("recipe_id").get_content() if parts else None, request.headers.get("idempotency-key")))
        return httpx.Response(200, json={"recipe_id": "recipe_1", "recipe_version_id": f"version_{len(seen)}"})

    client = CloudRSIClient(api_key="k", transport=httpx.MockTransport(handle))
    assert client.recipes_upsert(path) == {"recipe_id": "recipe_1", "recipe_version_id": "version_1"}
    assert client.recipes_upsert(path.as_uri(), recipe_id="recipe_1", idempotency_key="update-1") == {
        "recipe_id": "recipe_1", "recipe_version_id": "version_2"
    }
    assert seen == [(None, None), ("recipe_1", "update-1")]


def test_recipes_upsert_rejects_remote_file_uri_and_over_limit_zip(tmp_path):
    transport, seen = recording()
    client = CloudRSIClient(api_key="k", transport=transport)
    with pytest.raises(ValueError, match="local path"):
        client.recipes_upsert("file://remote.example/recipe.zip")
    path = tmp_path / "too-large.zip"
    with path.open("wb") as file:
        file.truncate(8 * 1024 * 1024 + 1)
    with pytest.raises(ValueError, match="8 MiB"):
        client.recipes_upsert(path)
    assert seen == []


def test_recipe_download_returns_exact_url_and_keeps_service_errors():
    zip_bytes = b"PK\x03\x04\x00\xff\xfe"
    signed = "https://rsi.example/objects/recipe.zip?signature=test%2Fvalue&expires=123"
    seen = []

    def handle(request):
        seen.append(request)
        if str(request.url) == signed:
            assert request.method == "GET"
            assert request.extensions["timeout"]["read"] == 7
            assert "authorization" not in request.headers
            assert "cookie" not in request.headers
            assert "x-auth-type" not in request.headers
            assert "x-virtual-user-id" not in request.headers
            assert "idempotency-key" not in request.headers
            return httpx.Response(200, content=zip_bytes, headers={"Content-Type": "application/zip"})
        assert request.method == "POST"
        assert request.url.path.startswith("/api/rsi/recipes/recipe_1/versions/")
        assert request.headers["authorization"] == "Bearer k"
        assert request.headers["x-virtual-user-id"] == "vu_a"
        if request.url.path.endswith("/version_1/download-url"):
            return httpx.Response(200, json={"url": signed}, headers={"Set-Cookie": "session=fixture; Path=/"})
        return httpx.Response(404, json={"error": {"code": "not_found", "message": "missing version"}})

    client = CloudRSIClient(
        api_key="k", timeout=7,
        virtual_user_id="vu_a", transport=httpx.MockTransport(handle),
    )
    assert client.recipe_download("recipe_1", recipe_version_id="version_1") == signed
    with pytest.raises(NotFound, match="missing version"):
        client.recipe_download("recipe_1", recipe_version_id="version_other")
    assert [request.method for request in seen] == ["POST", "POST"]

    assert client._download_recipe_zip(signed) == zip_bytes
    assert [request.method for request in seen] == ["POST", "POST", "GET"]


@pytest.mark.parametrize("url", [
    None,
    "/relative",
    "file:///tmp/recipe.zip",
    "https://user@objects.example/recipe.zip",
    "https://objects.example/recipe.zip#secret",
])
def test_recipe_download_rejects_invalid_signed_urls(url):
    calls = []

    def handle(request):
        calls.append(request.method)
        assert request.method == "POST"
        return httpx.Response(200, json={"url": url})

    client = CloudRSIClient(api_key="k", transport=httpx.MockTransport(handle))
    with pytest.raises(RSIError, match="invalid Recipe download URL"):
        client.recipe_download("recipe_1", recipe_version_id="version_1")
    assert calls == ["POST"]


@pytest.mark.parametrize("object_status", [302, 200])
def test_internal_recipe_zip_download_rejects_redirects_and_oversized_streams(object_status):
    calls = []

    def handle(request):
        calls.append(request.url.host)
        if request.url.host == "rsi.example":
            return httpx.Response(200, json={"url": "https://objects.example/recipe.zip?signature=secret"})
        assert request.url.host == "objects.example"
        if object_status == 302:
            return httpx.Response(302, headers={"Location": "https://redirect.example/recipe.zip"})
        return httpx.Response(200, stream=httpx.ByteStream(b"x" * (8 * 1024 * 1024 + 1)))

    client = CloudRSIClient(api_key="k", transport=httpx.MockTransport(handle))
    signed = client.recipe_download("recipe_1", recipe_version_id="version_1")
    with pytest.raises(RSIError, match="HTTP 302" if object_status == 302 else "8 MiB") as error:
        client._download_recipe_zip(signed)
    assert "signature" not in str(error.value)
    assert calls == ["rsi.example", "objects.example"]


@pytest.mark.parametrize("created_at", [None, "2026-11-23T09:00:00+08:00", "2026-11-23T09:00+08:00"])
def test_cloud_evidence_forwards_only_an_explicit_creation_time(tmp_path, created_at):
    context = tmp_path / "context.md"
    context.write_text("synthetic input", encoding="utf-8")
    evidence = {"context_path": str(context), "files": []}
    if created_at is not None:
        evidence["created_at"] = created_at
    transport, seen = recording()
    client = CloudRSIClient(api_key="fixture", transport=transport)
    client.execution_create(evidence=evidence, idempotency_key="first")
    client.execution_append_evidence("first", evidence=evidence)
    for request in seen:
        assert request["body"]["context"]["content"] == "synthetic input"
        if created_at is None:
            assert "created_at" not in request["body"]
        else:
            assert request["body"]["created_at"] == created_at


def test_cloud_append_may_omit_an_unchanged_context(tmp_path):
    feedback = tmp_path / "feedback.md"
    feedback.write_text("Keep it short.", encoding="utf-8")
    transport, seen = recording()
    client = CloudRSIClient(api_key="fixture", transport=transport)
    client.execution_append_evidence(
        "first", evidence={"files": [{"path": str(feedback), "role": "feedback"}]}
    )
    assert seen[0]["body"] == {
        "files": [{"name": "feedback.md", "content": "Keep it short.", "encoding": "utf-8", "role": "feedback"}]
    }
    with pytest.raises(ValueError, match="context_path or files"):
        client.execution_append_evidence("first", evidence={"files": []})
    with pytest.raises(ValueError, match="context_path"):
        client.execution_create(evidence={"files": []}, idempotency_key="second")
    assert len(seen) == 1


@pytest.mark.parametrize("created_at", [
    "20261123", "2026-11-23T09:00:00", "2026-02-30T09:00:00Z", 20261123,
    "0000-01-01T00:00:00Z", "0001-01-01T00:00:00+01:00", "9999-12-31T23:59:00-01:00",
])
def test_cloud_rejects_invalid_evidence_time_before_sending(tmp_path, created_at):
    context = tmp_path / "context.md"
    context.write_text("synthetic input", encoding="utf-8")
    evidence = {"context_path": str(context), "files": [], "created_at": created_at}
    transport, seen = recording()
    client = CloudRSIClient(api_key="fixture", transport=transport)
    with pytest.raises(ValueError, match="created_at"):
        client.execution_create(evidence=evidence, idempotency_key="first")
    with pytest.raises(ValueError, match="created_at"):
        client.execution_append_evidence("first", evidence=evidence)
    assert seen == []


@pytest.mark.parametrize(("mount", "resolved"), [
    ("/api/rsi", "/api/rsi"),
    ("/api", "/api/api/rsi"),
    ("/api/v1", "/api/v1/api/rsi"),
    ("/v1", "/v1/api/rsi"),
    ("/api/rsi/v1", "/api/rsi/v1/api/rsi"),
])
def test_only_the_rsi_mount_is_kept_and_other_paths_get_it_appended(monkeypatch, mount, resolved):
    urls = []
    monkeypatch.setenv("COSENS_RSI_BASE_URL", "https://example.test/nested" + mount + "/")
    with closing(CloudRSIClient(api_key="k", transport=httpx.MockTransport(
        lambda request: (urls.append(str(request.url)) or httpx.Response(200, json={}))
    ))) as client:
        client.execution_get("run")
    assert urls == ["https://example.test/nested" + resolved + "/executions/run"]


def test_recipe_destination_matches_only_the_same_base_and_virtual_user():
    from cosens.rsi.cloud import _matches_recipe_destination

    cn = "https://friday-rsi-cn.stardust-ai.com"
    current = {"base_url": cn + "/api/rsi", "virtual_user_id": "vu1"}
    assert _matches_recipe_destination(dict(current), current)
    assert not _matches_recipe_destination({**current, "virtual_user_id": "vu2"}, current)
    for base in (cn, cn + "/api", cn + "/api/v1", cn + "/v1", "https://other.test/api/rsi"):
        assert not _matches_recipe_destination({"base_url": base, "virtual_user_id": "vu1"}, current)


def test_cloud_create_carries_only_declared_source_episodes(tmp_path):
    context = tmp_path / "context.md"
    context.write_text("Report")
    evidence = {"context_path": str(context), "files": []}
    transport, seen = recording()
    client = CloudRSIClient(api_key="fixture", transport=transport)
    client.execution_create(evidence={**evidence, "episode_uuids": ["ep-a"]}, idempotency_key="create")
    assert seen[0]["body"]["episode_uuids"] == ["ep-a"]
    for invalid in [[" "], ["x" * 257], ["a", "a"], list(map(str, range(17)))]:
        with pytest.raises(ValueError):
            client.execution_create(evidence={**evidence, "episode_uuids": invalid}, idempotency_key="other")
    assert len(seen) == 1


def test_cloud_forwards_verified_json_artifact(tmp_path):
    context = tmp_path / "context.md"
    context.write_text("Report")
    artifact = tmp_path / "confirmed.json"
    artifact.write_text('{"ids": []}')
    transport, seen = recording()
    client = CloudRSIClient(api_key="fixture", transport=transport)
    client.execution_create(evidence={"context_path": str(context), "files": [
        {"role": "artifact", "path": str(artifact), "verify_json_as": "report.json"},
    ]}, idempotency_key="json")
    file, = seen[0]["body"]["files"]
    assert file["verify_json_as"] == "report.json" and file["role"] == "artifact"


def test_cloud_material_diagnostics_survive_transport():
    issues = [{"reason": "file_too_large", "name": "pic.png", "actual": 9, "limit": 8}]
    transport, _ = recording({
        ("GET", "/api/rsi/executions/rejected"): (422, {"error": {
            "code": "invalid_request", "message": "oversize", "issues": issues,
        }}),
    })
    client = CloudRSIClient(api_key="k", transport=transport)
    with pytest.raises(ValueError) as exc:
        client.execution_get("rejected")
    assert exc.value.status == 422 and exc.value.issues == issues
