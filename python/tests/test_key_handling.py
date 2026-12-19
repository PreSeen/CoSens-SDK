import asyncio
import logging
from contextlib import closing

import httpx
import pytest

from cosens.memory import MemoryError, get_memory
from cosens.rsi import RSIClient
from cosens.rsi.cloud import CloudRSIClient
from cosens.rsi.models import RSIError

KEY = "synthetic-client-test"
BASE = "https://memory.example/api/memory"


@pytest.mark.parametrize("key", ["", "  ", KEY + "\ninjected", KEY + "\x00", "Bearer " + KEY, KEY + "😀"])
def test_invalid_keys_stop_before_request(key, monkeypatch):
    monkeypatch.setenv("COSENS_API_KEY", "unrelated")
    async def no_send(*args, **kwargs):
        pytest.fail("invalid key sent")
    monkeypatch.setattr(httpx.AsyncClient, "send", no_send)
    with pytest.raises(ValueError, match="COSENS_API_KEY"):
        RSIClient(api_key=key, region="CN")
    with pytest.raises(ValueError, match="COSENS_API_KEY"):
        asyncio.run(get_memory(api_key=key, base_url=BASE))


@pytest.mark.parametrize("status", [401, 403, 422])
def test_redact_gateway_errors_and_send_clean_headers(monkeypatch, caplog, status):
    caplog.set_level(logging.DEBUG)
    monkeypatch.setenv("COSENS_API_KEY", f" {KEY}\r\n")
    def reply(request):
        assert request.headers["authorization"] == f"Bearer {KEY}"
        assert request.headers["user-agent"].startswith("cosens-sdk-python/")
        detail = {"message": f"denied {KEY}", "code": "invalid_request" if status == 422 else KEY,
                  "issues": [{KEY: KEY}], "details": {KEY: KEY}}
        return httpx.Response(status, json={"error": detail}, headers={"x-request-id": KEY})
    async def send(self, request):
        return reply(request)
    monkeypatch.setattr(httpx.AsyncClient, "send", send)
    with closing(CloudRSIClient(region="US", transport=httpx.MockTransport(reply))) as client:
        with pytest.raises(ValueError if status == 422 else RSIError) as rsi:
            client.recipe_list()
    with pytest.raises(MemoryError) as memory:
        asyncio.run(get_memory())
    for exc in (rsi.value, memory.value):
        assert "[REDACTED]" in str(exc)
        assert KEY not in repr((exc, vars(exc), exc.__context__, exc.__cause__, caplog.text))


@pytest.mark.parametrize("error", [httpx.ReadTimeout, httpx.ConnectError])
def test_transport_exception_is_detached(monkeypatch, error):
    monkeypatch.setenv("COSENS_API_KEY", KEY)
    def fail(request):
        raise error(KEY, request=request)
    async def send(self, request):
        fail(request)
    monkeypatch.setattr(httpx.AsyncClient, "send", send)
    with closing(CloudRSIClient(region="CN", transport=httpx.MockTransport(fail))) as client:
        with pytest.raises(RSIError) as rsi:
            client.recipe_list()
    with pytest.raises(MemoryError) as memory:
        asyncio.run(get_memory())
    for exc in (rsi.value, memory.value):
        assert exc.__context__ is None and exc.__cause__ is None
        assert KEY not in repr((exc, vars(exc)))


def test_missing_region_does_not_read_ambient_key(monkeypatch):
    monkeypatch.delenv("COSENS_RSI_BASE_URL", raising=False)
    import os
    original = os.getenv
    def guard(name, *args):
        assert name != "COSENS_API_KEY"
        return original(name, *args)
    monkeypatch.setattr(os, "getenv", guard)
    with pytest.raises(ValueError, match="region"):
        RSIClient()


def test_malformed_response_does_not_expose_json_body():
    def reply(request):
        return httpx.Response(200, text=KEY)
    with closing(CloudRSIClient(region="US", api_key=KEY, transport=httpx.MockTransport(reply))) as client:
        with pytest.raises(ValueError) as error:
            client.recipe_list()
        assert KEY not in repr(vars(error.value))
        assert error.value.__context__ is None


def test_shared_bearer_validated_before_use():
    with pytest.raises(ValueError, match="COSENS_API_KEY"):
        CloudRSIClient(region="CN", _shared_headers={"X-Auth-Type": "api_key", "Authorization": "Bearer a b"})
    def reply(request):
        assert request.headers["Authorization"] == "Bearer " + KEY
        return httpx.Response(200, json=[])
    with closing(CloudRSIClient(region="US", _shared_headers={"X-Auth-Type": "api_key", "Authorization": "bearer   " + KEY},
                                transport=httpx.MockTransport(reply))) as client:
        client.recipe_list()


@pytest.mark.parametrize('status', [200, 500, None])
def test_recipe_tool_and_catalogue_detach_request_and_response(status, monkeypatch):
    from types import SimpleNamespace
    from cosens.tools import dispatch
    from cosens.wrapper import _recipe_catalogue

    async def send(self, request, **kwargs):
        assert request.headers["authorization"] == "Bearer " + KEY
        if status is None:
            raise httpx.ConnectError(KEY, request=request)
        return httpx.Response(status, text=KEY, request=request)

    monkeypatch.setattr(httpx.AsyncClient, 'send', send)
    scope = SimpleNamespace(region="US", recipes=True, virtual_user_id=None, _tool_api_key=" " + KEY)
    for call in (dispatch("cosens_recipe_get", {"recipe_id": "example"}, scope),
                 _recipe_catalogue("US", None, KEY)):
        with pytest.raises((httpx.HTTPError, ValueError)) as caught:
            asyncio.run(call)
        exc = caught.value
        assert KEY not in repr((exc, vars(exc)))
        assert exc.__context__ is None and exc.__cause__ is None
        if isinstance(exc, httpx.HTTPStatusError):
            assert "authorization" not in exc.request.headers
            assert not exc.response.content


@pytest.mark.parametrize("scheme", ["Token", "Basic", "Bearer"])
def test_custom_authorization_preserved_and_redacted(scheme):
    headers = {"Authorization": scheme + " " + KEY}
    def reply(request):
        assert request.headers["Authorization"] == headers["Authorization"]
        return httpx.Response(403, json={"error": {"message": "denied " + KEY}})
    with closing(CloudRSIClient(region="US", _shared_headers=headers,
                                transport=httpx.MockTransport(reply))) as client:
        with pytest.raises(RSIError, match="REDACTED") as exc:
            client.recipe_list()
        assert KEY not in str(exc.value)
