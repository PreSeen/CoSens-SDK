"""OAuth access tokens authenticate Memory and cloud RSI as an alternative to API keys."""

import asyncio
from contextlib import closing
from functools import partial

import httpx
import pytest

from cosens import (
    MemoryError,
    document_upload,
    get_memory,
    get_memory_experience,
    memory_recall,
    upload_file,
    user_get,
)
from cosens.rsi import CloudRSIClient, RSIClient


def _mock_async_client(monkeypatch, handler):
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(handler)))


def _auth(request):
    return (
        str(request.url),
        request.headers["authorization"],
        request.headers["x-auth-type"],
        request.headers.get("x-cosens-auth-type"),
    )


def test_memory_headers_for_api_key_and_access_token(monkeypatch):
    seen = []

    def mock(request):
        seen.append(_auth(request))
        return httpx.Response(200, json={})

    monkeypatch.setenv("COSENS_API_KEY", "ambient-key")
    _mock_async_client(monkeypatch, mock)

    async def run():
        await memory_recall(query="a")
        await memory_recall(query="a", base_url="https://regional.example/memory", api_key="region-key")
        await memory_recall(query="a", access_token="oauth-token")
        await user_get(access_token="oauth-token", base_url="https://regional.example/memory")
        await get_memory(access_token="oauth-token")
        await get_memory_experience("e", access_token="oauth-token")

    asyncio.run(run())
    assert seen == [
        ("https://rsi.cosens.ai/api/memory/recall", "Bearer ambient-key", "api_key", None),
        ("https://regional.example/memory/recall", "Bearer region-key", "api_key", "api_key"),
        ("https://rsi.cosens.ai/api/memory/recall", "Bearer oauth-token", "mcp_access_token", None),
        ("https://regional.example/memory/user/get", "Bearer oauth-token", "mcp_access_token", "mcp_access_token"),
        ("https://rsi.cosens.ai/api/memory", "Bearer oauth-token", "mcp_access_token", None),
        ("https://rsi.cosens.ai/api/memory/experiences/e", "Bearer oauth-token", "mcp_access_token", None),
    ]


def test_memory_access_token_is_exclusive_explicit_and_bare(monkeypatch):
    def mock(request):
        raise AssertionError("no request is sent")

    monkeypatch.delenv("COSENS_API_KEY", raising=False)
    monkeypatch.setenv("COSENS_ACCESS_TOKEN", "ambient-token")
    _mock_async_client(monkeypatch, mock)

    async def run():
        with pytest.raises(ValueError, match="give api_key or access_token, not both"):
            await memory_recall(query="a", api_key="key", access_token="token")
        with pytest.raises(ValueError, match="give api_key or access_token, not both"):
            await get_memory(base_url="https://regional.example/memory", api_key="key", access_token="token")
        for bad in ("", "two words", "line\nbreak", "tab\t", 42):
            with pytest.raises(ValueError, match="access_token must be a bare OAuth access token"):
                await memory_recall(query="a", access_token=bad)
        # No environment fallback for a token: without credentials the API key rule applies.
        with pytest.raises(ValueError, match="COSENS_API_KEY"):
            await memory_recall(query="a")
        with pytest.raises(ValueError, match="base_url and api_key must be supplied together"):
            await memory_recall(query="a", base_url="https://regional.example/memory")
        with pytest.raises(ValueError, match="HTTPS"):
            await memory_recall(query="a", base_url="http://regional.example/memory", access_token="token")

    asyncio.run(run())


def test_memory_errors_redact_the_access_token(monkeypatch):
    def mock(request):
        return httpx.Response(
            401,
            json={"error": {"message": "invalid oauth-token", "code": "bad oauth-token", "details": {"oauth-token": ["oauth-token"]}}},
            headers={"x-request-id": "req-oauth-token"},
        )

    _mock_async_client(monkeypatch, mock)

    async def run():
        with pytest.raises(MemoryError, match=r"invalid \[REDACTED\]") as exc:
            await memory_recall(query="a", access_token="oauth-token")
        error = exc.value
        assert (error.status, error.code, error.request_id) == (401, "bad [REDACTED]", "req-[REDACTED]")
        assert error.details == {"[REDACTED]": ["[REDACTED]"]}

    asyncio.run(run())


def test_document_upload_forwards_the_access_token(monkeypatch, tmp_path):
    seen = []

    def mock(request):
        seen.append(_auth(request) + (request.headers.get("x-virtual-user-id"),))
        if request.url.path.endswith("/api/v1/files"):
            return httpx.Response(201, json={"data": {"file_id": "file_1"}})
        return httpx.Response(200, json={"batch_id": "batch_1"})

    monkeypatch.setenv("COSENS_API_KEY", "ambient-key")
    _mock_async_client(monkeypatch, mock)
    path = tmp_path / "report.txt"
    path.write_text("content")

    async def run():
        await document_upload(path=path, access_token="oauth-token", virtual_user_id="vu_1")
        await document_upload(
            path=path, access_token="oauth-token",
            base_url="https://cn.example/memory", file_base_url="https://cn.example/files",
        )
        await document_upload(path=path, access_token="oauth-token", file_base_url="https://cn.example/files")
        await upload_file(path=path, access_token="oauth-token")
        with pytest.raises(ValueError, match="file_base_url is required"):
            await document_upload(path=path, access_token="oauth-token", base_url="https://cn.example/memory")
        with pytest.raises(ValueError, match="api_key or access_token is required with file_base_url"):
            await document_upload(path=path, file_base_url="https://cn.example/files")
        with pytest.raises(ValueError, match="not both"):
            await document_upload(path=path, access_token="oauth-token", api_key="key")
        with pytest.raises(ValueError, match="bare OAuth access token"):
            await document_upload(path=path, access_token="bad token")

    asyncio.run(run())
    token = ("Bearer oauth-token", "mcp_access_token")
    assert seen == [
        ("https://api.cosens.ai/api/v1/files", *token, None, "vu_1"),
        ("https://rsi.cosens.ai/api/memory/document/upload", *token, None, "vu_1"),
        ("https://cn.example/files/api/v1/files", *token, "mcp_access_token", None),
        ("https://cn.example/memory/document/upload", *token, "mcp_access_token", None),
        ("https://cn.example/files/api/v1/files", *token, "mcp_access_token", None),
        ("https://rsi.cosens.ai/api/memory/document/upload", *token, None, None),
        ("https://api.cosens.ai/api/v1/files", *token, None, None),
    ]


def _recording():
    seen = []

    def handle(request):
        seen.append(request.headers)
        return httpx.Response(200, json={})

    return httpx.MockTransport(handle), seen


def test_cloud_client_authenticates_with_access_token(monkeypatch):
    monkeypatch.setenv("COSENS_RSI_BASE_URL", "https://rsi.example/api/rsi")
    monkeypatch.setenv("COSENS_API_KEY", "ambient-key")
    transport, seen = _recording()
    with closing(CloudRSIClient(access_token="oauth-token", transport=transport, virtual_user_id="vu_1")) as client:
        client.execution_get("run")
    with closing(CloudRSIClient(transport=transport)) as client:
        client.execution_get("run")
    assert (seen[0]["authorization"], seen[0]["x-auth-type"], seen[0]["x-virtual-user-id"]) == (
        "Bearer oauth-token", "mcp_access_token", "vu_1",
    )
    assert (seen[1]["authorization"], seen[1]["x-auth-type"]) == ("Bearer ambient-key", "api_key")
    with pytest.raises(ValueError, match="give api_key or access_token, not both"):
        CloudRSIClient(api_key="k", access_token="oauth-token")
    for bad in ("", "two words", 7):
        with pytest.raises(ValueError, match="access_token must be a bare OAuth access token"):
            CloudRSIClient(access_token=bad)
    monkeypatch.delenv("COSENS_API_KEY")
    with pytest.raises(ValueError, match="COSENS_API_KEY"):
        CloudRSIClient()


def test_cloud_shared_headers_are_unchanged_by_access_token(monkeypatch):
    monkeypatch.setenv("COSENS_RSI_BASE_URL", "https://rsi.example/api/rsi")
    transport, seen = _recording()
    shared = {"Authorization": "Bearer shared", "X-Auth-Type": "api_key"}
    with closing(CloudRSIClient(access_token="oauth-token", _shared_headers=shared, transport=transport)) as client:
        client.execution_get("run")
    assert (seen[0]["authorization"], seen[0]["x-auth-type"]) == ("Bearer shared", "api_key")


def test_rsi_client_forwards_access_token_in_cloud_mode(tmp_path, monkeypatch):
    monkeypatch.delenv("COSENS_API_KEY", raising=False)
    transport, seen = _recording()
    monkeypatch.setattr(
        "cosens.rsi.cloud.CloudRSIClient", lambda **options: CloudRSIClient(transport=transport, **options),
    )
    with closing(RSIClient(access_token="oauth-token", region="US", virtual_user_id="vu_1")) as client:
        assert isinstance(client, CloudRSIClient)
        client.execution_get("run")
    assert (seen[0]["authorization"], seen[0]["x-auth-type"], seen[0]["x-virtual-user-id"]) == (
        "Bearer oauth-token", "mcp_access_token", "vu_1",
    )
    with pytest.raises(ValueError, match="not both"):
        RSIClient(api_key="k", access_token="oauth-token", region="US")
    with pytest.raises(ValueError, match="access_token is for mode='cloud'"):
        RSIClient(data_dir=tmp_path, access_token="oauth-token")


def test_non_ascii_access_token_is_refused_before_any_request():
    import asyncio

    import pytest

    from cosens import list_virtual_users, memory_recall
    from cosens.rsi.cloud import CloudRSIClient

    token = "SECRETtokén123"
    for call in (
        lambda: asyncio.run(memory_recall(query="x", access_token=token)),
        lambda: asyncio.run(list_virtual_users(access_token=token)),
        lambda: CloudRSIClient(access_token=token, region="US"),
    ):
        with pytest.raises(ValueError) as caught:
            call()
        assert "SECRET" not in repr(caught.value.args)


def test_memory_and_cloud_failures_carry_a_code(monkeypatch):
    from cosens import MemoryError as CoSensMemoryError, memory_recall
    from cosens.rsi.models import RSIError

    replies = []
    _mock_async_client(monkeypatch, lambda request: replies.pop(0)(request))

    def timeout(request):
        raise httpx.ReadTimeout("slow", request=request)

    def down(request):
        raise httpx.ConnectError("down")

    async def run():
        for reply, code in ((timeout, "timeout"), (down, "network_error"), (lambda request: httpx.Response(200, content=b"x"), "invalid_response")):
            replies.append(reply)
            with pytest.raises(CoSensMemoryError) as exc:
                await memory_recall(query="q", access_token="oauth-token")
            assert exc.value.code == code and exc.value.__context__ is None

    asyncio.run(run())

    def cloud(reply):
        return closing(CloudRSIClient(access_token="oauth-token", region="US", transport=httpx.MockTransport(reply)))

    with cloud(timeout) as client, pytest.raises(RSIError, match="timed out") as exc:
        client.execution_get("run")
    assert exc.value.code == "timeout"
    with cloud(lambda request: httpx.Response(200, json={"recipes": []})) as client, pytest.raises(RSIError) as exc:
        client.recipe_list()
    assert exc.value.code == "invalid_response"


def test_file_service_reply_without_file_id_is_invalid_response(monkeypatch, tmp_path):
    path = tmp_path / "a.txt"
    path.write_text("x")
    _mock_async_client(monkeypatch, lambda request: httpx.Response(200, json={"data": {}}))
    with pytest.raises(MemoryError) as exc:
        asyncio.run(upload_file(path=str(path), access_token="oauth-token"))
    assert exc.value.code == "invalid_response"
