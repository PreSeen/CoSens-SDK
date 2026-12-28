"""Virtual User management against the CoSens account service, with a faked HTTP layer."""

import asyncio
import json
from functools import partial

import httpx
import pytest

from cosens import VirtualUserError, create_virtual_user, get_virtual_user, list_virtual_users

VU = {
    "vuId": "vu_1",
    "name": "Visitor",
    "ownerAccountId": "acc_1",
    "role": "owner",
    "createdAt": "2026-12-18T00:00:00Z",
    "updatedAt": "2026-12-18T00:00:00Z",
}


def envelope(data=None, error=None):
    return {"requestId": "req_1", "timestamp": "2026-12-18T00:00:00Z", "data": data, "error": error}


def serve(monkeypatch, respond):
    seen = []

    def handler(request):
        seen.append(request)
        return respond(request)

    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(handler)))
    return seen


def test_create_list_and_get_send_the_access_token(monkeypatch):
    def respond(request):
        if request.method == "POST":
            return httpx.Response(201, json=envelope(VU))
        if request.url.path == "/api/v1/virtual-users":
            return httpx.Response(200, json=envelope([VU]))
        return httpx.Response(200, json=envelope(VU))

    seen = serve(monkeypatch, respond)
    monkeypatch.setenv("COSENS_API_KEY", "ambient-key")

    async def run():
        assert await create_virtual_user(name="  Visitor ", access_token="oauth-token") == VU
        assert await list_virtual_users(access_token="oauth-token") == [VU]
        assert await get_virtual_user("vu/1", access_token="oauth-token", base_url="https://account.example/") == VU
        assert await get_virtual_user("vu/1", access_token="oauth-token", base_url="https://account.example/api/v1/") == VU

    asyncio.run(run())
    assert [(r.method, str(r.url)) for r in seen] == [
        ("POST", "https://api.cosens.ai/api/v1/virtual-users"),
        ("GET", "https://api.cosens.ai/api/v1/virtual-users"),
        ("GET", "https://account.example/api/v1/virtual-users/vu%2F1"),
        ("GET", "https://account.example/api/v1/virtual-users/vu%2F1"),
    ]
    assert json.loads(seen[0].content) == {"name": "Visitor"}
    for request in seen:
        assert request.headers["authorization"] == "Bearer oauth-token"
        assert request.headers["accept"] == "application/json"
        assert request.headers["user-agent"].startswith("cosens-sdk-python/")
        assert "x-auth-type" not in request.headers
        assert "x-cosens-auth-type" not in request.headers
    assert seen[0].headers["content-type"] == "application/json"
    assert "content-type" not in seen[1].headers


def test_envelope_errors_and_non_2xx_raise_virtual_user_error(monkeypatch):
    responses = iter([
        httpx.Response(200, json=envelope(None, {"code": "vu_limit", "message": "limit for oauth-token"})),
        httpx.Response(401, json=envelope(None, {"code": "token_invalid", "message": "Unauthorized"}), headers={"x-request-id": "hdr_1"}),
        httpx.Response(500, text="boom"),
        httpx.Response(302, headers={"location": "https://elsewhere.example/"}),
        httpx.Response(200, text="not json"),
        httpx.Response(200, json=envelope(None)),
        httpx.Response(200, json=envelope({"name": "no id"})),
        httpx.Response(404, json={"unexpected": True}),
    ])
    serve(monkeypatch, lambda request: next(responses))

    async def run():
        with pytest.raises(VirtualUserError, match=r"limit for \[REDACTED\]") as exc:
            await create_virtual_user(name="Visitor", access_token="oauth-token")
        assert (exc.value.status, exc.value.code, exc.value.request_id) == (200, "vu_limit", "req_1")
        with pytest.raises(VirtualUserError, match="Unauthorized") as exc:
            await list_virtual_users(access_token="oauth-token")
        assert (exc.value.status, exc.value.code, exc.value.request_id) == (401, "token_invalid", "hdr_1")
        with pytest.raises(VirtualUserError, match="Internal Server Error") as exc:
            await list_virtual_users(access_token="oauth-token")
        assert exc.value.status == 500
        with pytest.raises(VirtualUserError, match="redirects are not followed") as exc:
            await get_virtual_user("vu_1", access_token="oauth-token")
        assert exc.value.status == 302
        with pytest.raises(VirtualUserError, match="invalid JSON"):
            await get_virtual_user("vu_1", access_token="oauth-token")
        with pytest.raises(VirtualUserError, match="unexpected response"):
            await get_virtual_user("vu_1", access_token="oauth-token")
        with pytest.raises(VirtualUserError, match="unexpected response"):
            await get_virtual_user("vu_1", access_token="oauth-token")
        with pytest.raises(VirtualUserError, match="Not Found") as exc:
            await get_virtual_user("vu_1", access_token="oauth-token")
        assert (exc.value.status, exc.value.code) == (404, None)

    asyncio.run(run())


def test_transport_failure_raises_virtual_user_error(monkeypatch):
    def respond(request):
        raise httpx.ConnectError("down for oauth-token")

    serve(monkeypatch, respond)

    async def run():
        with pytest.raises(VirtualUserError, match="request failed") as exc:
            await list_virtual_users(access_token="oauth-token")
        assert "oauth-token" not in str(exc.value)

    asyncio.run(run())


def test_validation_happens_before_any_request(monkeypatch):
    seen = serve(monkeypatch, lambda request: httpx.Response(200, json=envelope(VU)))
    monkeypatch.setenv("COSENS_API_KEY", "ambient-key")

    async def run():
        for name in ("", "   ", "x" * 161, None, 3):
            with pytest.raises(ValueError, match="name must be 1–160 characters"):
                await create_virtual_user(name=name, access_token="oauth-token")
        assert (await create_virtual_user(name="x" * 160, access_token="oauth-token")) == VU
        for token in (None, "", "two words", "line\n"):
            with pytest.raises(ValueError, match="access_token must be a bare OAuth access token"):
                await list_virtual_users(access_token=token)
        for vu_id in ("", ".", "..", None):
            with pytest.raises(ValueError, match="virtual_user_id must be a nonempty safe path segment"):
                await get_virtual_user(vu_id, access_token="oauth-token")
        for url in ("http://account.example", "https://user:pw@account.example", "https://account.example/?x=1"):
            with pytest.raises(ValueError, match="base_url"):
                await list_virtual_users(access_token="oauth-token", base_url=url)
        with pytest.raises(TypeError):
            await list_virtual_users()

    asyncio.run(run())
    assert len(seen) == 1


def test_failures_carry_a_code(monkeypatch):
    replies = []

    def respond(request):
        return replies.pop(0)(request)

    serve(monkeypatch, respond)

    def timeout(request):
        raise httpx.ReadTimeout("slow", request=request)

    def down(request):
        raise httpx.ConnectError("down")

    async def run():
        replies.append(timeout)
        with pytest.raises(VirtualUserError, match="timed out") as exc:
            await list_virtual_users(access_token="oauth-token")
        assert exc.value.code == "timeout" and exc.value.__context__ is None
        replies.append(down)
        with pytest.raises(VirtualUserError) as exc:
            await list_virtual_users(access_token="oauth-token")
        assert exc.value.code == "network_error"
        for body in (b"not json", json.dumps(envelope({"vuId": "vu_1"})).encode(), json.dumps(envelope([{"name": "x"}])).encode()):
            replies.append(lambda request, body=body: httpx.Response(200, content=body))
            with pytest.raises(VirtualUserError) as exc:
                await list_virtual_users(access_token="oauth-token")
            assert exc.value.code == "invalid_response"

    asyncio.run(run())


def test_plain_http_only_for_this_machine(monkeypatch):
    seen = serve(monkeypatch, lambda request: httpx.Response(200, json=envelope([])))

    async def run():
        for base in ("http://localhost:8080", "http://127.0.0.1:9000/api", "http://[::1]:7000"):
            await list_virtual_users(access_token="oauth-token", base_url=base)
            assert seen[-1].url.scheme == "http"
        seen.clear()
        for base in ("http://api.example.com", "http://localhost.example.com", "http://10.0.0.1"):
            with pytest.raises(ValueError, match="HTTPS"):
                await list_virtual_users(access_token="oauth-token", base_url=base)
        assert seen == []

    asyncio.run(run())
