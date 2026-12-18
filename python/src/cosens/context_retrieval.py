"""Retrieve scoped external context as data, separate from model instructions."""
import asyncio
import json
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from .turn_boundary import Turn

_RETRIEVAL_TIMEOUT_SECONDS = 0.6

Service = Callable[..., Awaitable[Any]]

@dataclass(eq=False, init=False)
class ContextScope:
    """Create one scope per authenticated identity, including each virtual user."""
    _identity: str = field(init=False, repr=False)

    def __init__(self, identity: str):
        if not isinstance(identity, str) or not identity:
            raise ValueError("scope identity must be a non-empty string")
        object.__setattr__(self, '_identity', identity)
        self._lock = threading.Lock()
        self._value = None
        self._cached = False
        self._pending = {}
        self._expires = 0
        self._revision = 0

    def invalidate(self):
        with self._lock:
            self._value, self._cached = None, False
            self._pending.clear()
            self._revision += 1

    @property
    def identity(self) -> str:
        return self._identity

    def __setattr__(self, name, value):
        if name in ('identity', '_identity') and hasattr(self, '_identity'):
            raise AttributeError('scope identity is immutable')
        object.__setattr__(self, name, value)
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False, repr=False)
    _value: Any = field(default=None, init=False, repr=False)
    _cached: bool = field(default=False, init=False, repr=False)
    _pending: dict = field(default_factory=dict, init=False, repr=False)


@dataclass(frozen=True)
class ContextResult:
    external_context: dict[str, Any]
    diagnostics: dict[str, str]
    catalogue_partial: bool = False


async def _invoke(fn, *args):
    return await fn(*args)


def _consume(task):
    if not task.cancelled():
        task.exception()


def _profile(scope, fn):
    loop = asyncio.get_running_loop()
    with scope._lock:
        if scope._cached and time.monotonic() >= scope._expires:
            scope._value, scope._cached = None, False
            scope._pending.clear()
            scope._revision += 1
        if scope._cached:
            value = scope._value
            async def cached():
                return value
            return asyncio.create_task(cached()), None
        entry = scope._pending.get(loop)
        if entry is None:
            task = loop.create_task(_invoke(fn, scope))
            entry = [task, 0]
            scope._pending[loop] = entry
            def finished(done):
                with scope._lock:
                    current = scope._pending.get(loop) is entry
                    if current:
                        del scope._pending[loop]
                    if not done.cancelled():
                        error = done.exception()
                        if current and not scope._cached and error is None and done.result() is not None:
                            scope._value, scope._cached = done.result(), True
                            scope._expires = time.monotonic() + 300
            task.add_done_callback(finished)
        entry[1] += 1
        return entry[0], (loop, entry)


def _release(scope, registration):
    if registration is None:
        return
    loop, entry = registration
    with scope._lock:
        entry[1] -= 1
        if not entry[1] and not entry[0].done():
            if scope._pending.get(loop) is entry:
                del scope._pending[loop]
            entry[0].cancel()


def _catalogue(value):
    if not isinstance(value, list) or any(not isinstance(item, dict) for item in value):
        raise ValueError("invalid recipe list")
    kept = []
    partial = False
    for item in value:
        candidate = kept + [item]
        if len(json.dumps(candidate, ensure_ascii=False)) > 4000:
            partial = True
            continue
        kept.append(item)
    return kept, partial


class ContextEnricher:
    def __init__(self, *, profile: Service, recall: Service, recipes: Service,
                 memory: bool = True, recipe: bool = True):
        self.profile, self.recall, self.recipes = profile, recall, recipes
        self.memory, self.recipe = memory, recipe

    async def enrich(self, request: dict, turn: Turn, scope: ContextScope) -> ContextResult:
        if turn.continuation or not turn.text:
            return ContextResult({}, {})
        tasks = {}
        registration = None
        if self.memory:
            tasks['profile'], registration = _profile(scope, self.profile)
            with scope._lock:
                revision = scope._revision
            tasks['recall'] = asyncio.create_task(_invoke(self.recall, scope, turn.text, 1000))
            tasks['recall'].add_done_callback(_consume)
        if self.recipe:
            tasks['recipes'] = asyncio.create_task(_invoke(self.recipes, scope, turn.text))
            tasks['recipes'].add_done_callback(_consume)
        if not tasks:
            return ContextResult({}, {})
        try:
            _, pending = await asyncio.wait(tasks.values(), timeout=_RETRIEVAL_TIMEOUT_SECONDS)
            values, diagnostics, partial = {}, {}, False
            for name, task in tasks.items():
                if task in pending or task.cancelled():
                    diagnostics[name] = 'timeout'
                    if name != 'profile':
                        task.cancel()
                elif task.exception() is not None:
                    error = task.exception()
                    status = getattr(error, 'status', None) or getattr(getattr(error, 'response', None), 'status_code', None)
                    diagnostics[name] = 'authentication_failed' if status in (401, 403) else 'error'
                else:
                    value = task.result()
                    if name == 'recipes':
                        try:
                            value, partial = _catalogue(value)
                        except (TypeError, ValueError, OverflowError):
                            diagnostics[name] = 'invalid_result'
                            continue
                    if value:
                        values[name] = value
            if self.memory:
                if 'authentication_failed' in diagnostics.values():
                    scope.invalidate()
                    values.pop('profile', None)
                with scope._lock:
                    if revision != scope._revision:
                        values.pop('profile', None)
            return ContextResult(values, diagnostics, partial)
        except asyncio.CancelledError:
            for name, task in tasks.items():
                if name != 'profile':
                    task.cancel()
            raise
        finally:
            _release(scope, registration)
