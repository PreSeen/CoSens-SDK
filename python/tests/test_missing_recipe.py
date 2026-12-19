import asyncio
from types import SimpleNamespace

import httpx
import pytest

from cosens.tools import dispatch


def test_missing_recipe_is_reported_to_agent(monkeypatch):
    status = 404
    payload = {"error": {"code": "not_found"}}

    async def get(self, url, **kwargs):
        return httpx.Response(status, json=payload, request=httpx.Request("GET", url))

    monkeypatch.setattr(httpx.AsyncClient, "get", get)
    scope = SimpleNamespace(region="US", recipes=True, virtual_user_id=None,
                            _tool_api_key="test", _pending_recipe={"id": "old"})

    def read():
        return asyncio.run(dispatch("cosens_recipe_get", {"recipe_id": "missing"}, scope))

    assert read()["error"] == "recipe_not_found"
    assert scope._pending_recipe is None
    payload = {"detail": "Not Found"}
    with pytest.raises(httpx.HTTPStatusError):
        read()
    status = 500
    with pytest.raises(httpx.HTTPStatusError):
        read()
