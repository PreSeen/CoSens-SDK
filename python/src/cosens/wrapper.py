"""Transparent entry point for wrapping an OpenAI-compatible client."""

import os
import inspect
from copy import copy
from collections.abc import Iterable
from dataclasses import dataclass

from .turn_boundary import parse_turn


def _unsupported_input(request):
    items = request.get("messages", request.get("input"))
    if isinstance(items, Iterable) and not isinstance(items, (str, list, tuple)):
        return True
    if isinstance(items, (list, tuple)) and items and isinstance(items[-1], dict):
        content = items[-1].get("content")
        return isinstance(content, Iterable) and not isinstance(content, (str, list, tuple))
    return False


@dataclass
class Scope:
    region: str
    virtual_user_id: str | None
    memory: bool
    recipes: bool
    learning: bool
    before_learn: object
    # Last invocation only; concurrent calls may overwrite this best-effort diagnostic.
    last_diagnostic: str | None = None

    def execute(self, create, args, kwargs, turn):
        return create(*args, **kwargs)


class _Proxy:
    def __init__(self, target, scope, path=(), streaming_response=False, async_client=False):
        object.__setattr__(self, "_target", target)
        object.__setattr__(self, "_scope", scope)
        object.__setattr__(self, "_path", path)
        object.__setattr__(self, "_streaming_response", streaming_response)
        object.__setattr__(self, "_async_client", async_client)

    def __setattr__(self, name, value):
        if name in {"_target", "_scope", "_path", "_streaming_response", "_async_client"}:
            object.__setattr__(self, name, value)
        else:
            setattr(self._target, name, value)

    def __delattr__(self, name):
        if name in {"_target", "_scope", "_path", "_streaming_response", "_async_client"}:
            raise AttributeError(f"cannot delete {name}")
        delattr(self._target, name)

    def __enter__(self):
        target = self._target.__enter__()
        return self if target is self._target else _Proxy(target, self._scope, self._path, self._streaming_response, self._async_client)

    def __exit__(self, *args):
        return self._target.__exit__(*args)

    async def __aenter__(self):
        target = await self._target.__aenter__()
        return self if target is self._target else _Proxy(target, self._scope, self._path, self._streaming_response, self._async_client)

    async def __aexit__(self, *args):
        return await self._target.__aexit__(*args)

    def __getattr__(self, name):
        value = getattr(self._target, name)
        if name in ("with_raw_response", "with_streaming_response"):
            return _Proxy(value, self._scope, self._path, name == "with_streaming_response", self._async_client)
        if not self._path and name in ("with_options", "copy"):
            def clone(*args, **kwargs):
                cloned_scope = copy(self._scope)
                cloned_scope.last_diagnostic = None
                return _ClientProxy(value(*args, **kwargs), cloned_scope, async_client=self._async_client)
            return clone
        path = (*self._path, name)
        if path in (("responses",), ("chat",), ("chat", "completions")):
            return _Proxy(value, self._scope, path, self._streaming_response, self._async_client)
        if name in ("create", "stream") and self._path in (("responses",), ("chat", "completions")):
            def execute(*args, **kwargs):
                request = args[0] if args and isinstance(args[0], dict) else kwargs
                turn = parse_turn(request)
                return self._scope.execute(value, args, kwargs, turn)
            if not self._streaming_response and name == "create" and inspect.iscoroutinefunction(inspect.unwrap(value)):
                async def create(*args, **kwargs):
                    return await execute(*args, **kwargs)
                invoke = create
            else:
                invoke = execute
            try:
                signature = inspect.signature(value)
            except (TypeError, ValueError):
                signature = None

            def guarded(*args, **kwargs):
                self._scope.last_diagnostic = None
                if signature is not None:
                    try:
                        signature.bind(*args, **kwargs)
                    except TypeError:
                        # Let the SDK produce its own error, at its own time.
                        return value(*args, **kwargs)
                request = args[0] if args and isinstance(args[0], dict) else kwargs
                if _unsupported_input(request):
                    self._scope.last_diagnostic = "CoSens skipped enhancement: input iterable cannot be safely inspected; pass a list or tuple to enable enhancement"
                    return value(*args, **kwargs)
                return invoke(*args, **kwargs)
            if inspect.iscoroutinefunction(value) and hasattr(inspect, "markcoroutinefunction"):
                inspect.markcoroutinefunction(guarded)
            return guarded
        return value


class _ClientProxy(_Proxy):
    @property
    def _cosens_scope(self):
        return self._scope


def cosens(client, region=None, virtual_user_id=None, memory=True, recipes=True, learning=True, before_learn=None):
    """Wrap a client without changing the native create call or its return value."""
    if isinstance(client, _ClientProxy):
        raise ValueError("client is already wrapped by CoSens")
    region = region if region is not None else os.environ.get("COSENS_REGION")
    if region not in ("CN", "CN-dev", "US", "US-dev"):
        raise ValueError("region must be 'CN', 'CN-dev', 'US', or 'US-dev'")
    if virtual_user_id is not None and (not isinstance(virtual_user_id, str) or not virtual_user_id or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in virtual_user_id)):
        raise ValueError("virtual_user_id must be a nonempty header value")
    responses = getattr(client, "responses", None)
    chat = getattr(client, "chat", None)
    completions = getattr(chat, "completions", None)
    create = getattr(responses, "create", None) or getattr(completions, "create", None)
    async_client = create is not None and inspect.iscoroutinefunction(inspect.unwrap(create))
    return _ClientProxy(client, Scope(region, virtual_user_id, memory, recipes, learning, before_learn), async_client=async_client)
