"""Synchronous native stream continuation for complete, internal tool batches."""
import asyncio
import inspect
import json
import threading
from types import SimpleNamespace

from .tools import ToolBatchError, ToolCancelled, ToolHandoff, _get, _plain


def _run(coro):
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    result = []
    def run():
        try:
            result.append((True, asyncio.run(coro)))
        except BaseException as exc:
            result.append((False, exc))
    thread = threading.Thread(target=run)
    thread.start()
    thread.join()
    if not result[0][0]:
        raise result[0][1]
    return result[0][1]


def _remember_event(event, remember):
    ids = []
    identifier = _get(event, 'id') or _get(_get(event, 'response'), 'id')
    if identifier:
        ids.append(identifier)
    item = _get(event, 'item')
    if _get(item, 'type') == 'function_call' and _get(item, 'call_id'):
        ids.append(_get(item, 'call_id'))
    for choice in _get(event, 'choices', []) or []:
        for call in _get(_get(choice, 'delta'), 'tool_calls', []) or []:
            if _get(call, 'id'):
                ids.append(_get(call, 'id'))
    for identifier in ids:
        remember(SimpleNamespace(id=identifier))


class _sync_chain:
    def __init__(self, events, stream, remember):
        self._events = iter(events)
        self._stream = stream
        self._remember = remember
        self._closed = False

    def __iter__(self):
        return self

    def __next__(self):
        if self._closed:
            raise StopIteration
        try:
            try:
                event = next(self._events)
            except StopIteration:
                if self._stream is None:
                    raise
                event = next(self._stream)
            _remember_event(event, self._remember)
            return event
        except BaseException:
            self.close()
            raise

    def close(self):
        if not self._closed:
            self._closed = True
            if self._stream is not None:
                self._stream.close()


class Stream:
    def __init__(self, first, request, create, dispatch, enabled, validate, remember):
        self._current = first
        self._iterator = self._iterate(request, create, dispatch, enabled, validate, remember)
        self._closed = False
        self._transferred = False

    def __iter__(self):
        return self

    def __next__(self):
        return next(self._iterator)

    def close(self):
        if not self._closed:
            self._closed = True
            self._iterator.close()
            if not self._transferred:
                self._current.close()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()

    def __getattr__(self, name):
        return getattr(self._current, name)

    def _iterate(self, request, create, dispatch, enabled, validate, remember):
        current = dict(request)
        chat = 'messages' in current
        completed = []
        used = set()
        for turn in range(5):
            events, calls = [], {}
            response, response_id, finish, host = None, None, None, False
            try:
                for event in self._current:
                    if host:
                        if chat:
                            response_id = _get(event, 'id') or response_id
                            for choice in _get(event, 'choices', []) or []:
                                finish = _get(choice, 'finish_reason') or finish
                                for call in _get(_get(choice, 'delta'), 'tool_calls', []) or []:
                                    index, identifier = _get(call, 'index'), _get(call, 'id')
                                    if isinstance(index, int) and identifier:
                                        calls.setdefault(index, {})['id'] = identifier
                        elif _get(event, 'type') in ('response.completed', 'response.failed', 'response.incomplete'):
                            response = _get(event, 'response')
                            finish = _get(response, 'status')
                        if completed:
                            if chat:
                                choices = _get(event, 'choices', []) or []
                                has_tool = any(_get(_get(c, 'delta'), 'tool_calls') for c in choices)
                            else:
                                has_tool = (_get(event, 'type') == 'response.output_item.added' and
                                            _get(_get(event, 'item'), 'type') == 'function_call')
                            if has_tool:
                                remember(SimpleNamespace(id=response_id))
                                self._transferred = True
                                raise ToolHandoff(_sync_chain([event], self._current, remember), current, list(completed))
                        yield event
                        continue
                    events.append(event)
                    if chat:
                        response_id = _get(event, 'id') or response_id
                        choices = _get(event, 'choices', []) or []
                        if len(choices) > 1 or (choices and _get(choices[0], 'index') != 0):
                            host = True
                        elif choices:
                            choice = choices[0]
                            delta = _get(choice, 'delta')
                            if _get(delta, 'content') or _get(delta, 'refusal'):
                                host = True
                            for call in _get(delta, 'tool_calls', []) or []:
                                index = _get(call, 'index')
                                if not isinstance(index, int):
                                    host = True
                                    continue
                                entry = calls.setdefault(index, {'id': None, 'name': '', 'arguments': '', 'type': None})
                                identifier = _get(call, 'id')
                                if identifier and entry['id'] and identifier != entry['id']:
                                    host = True
                                entry['id'] = identifier or entry['id']
                                entry['type'] = _get(call, 'type') or entry['type']
                                fn = _get(call, 'function')
                                entry['name'] += _get(fn, 'name') or ''
                                entry['arguments'] += _get(fn, 'arguments') or ''
                            finish = _get(choice, 'finish_reason') or finish
                    else:
                        kind = _get(event, 'type')
                        if kind in ('response.output_text.delta', 'response.refusal.delta') and _get(event, 'delta'):
                            host = True
                        if kind == 'response.created':
                            response_id = _get(_get(event, 'response'), 'id')
                        if kind in ('response.output_item.added', 'response.output_item.done'):
                            item = _get(event, 'item')
                            index = _get(event, 'output_index')
                            if _get(item, 'type') == 'function_call':
                                entry = calls.setdefault(index, {'id': None, 'item_id': None, 'name': '', 'arguments': ''})
                                item_id, call_id = _get(item, 'id'), _get(item, 'call_id')
                                if (entry['item_id'] and item_id != entry['item_id']) or (entry['id'] and call_id != entry['id']):
                                    host = True
                                entry['item_id'], entry['id'] = item_id, call_id
                                entry['name'] = _get(item, 'name') or entry['name']
                                if kind.endswith('.done') and _get(item, 'arguments') != entry['arguments']:
                                    host = True
                            elif _get(item, 'type') not in ('reasoning', 'message'):
                                host = True
                        if kind == 'response.function_call_arguments.delta':
                            entry = calls.get(_get(event, 'output_index'))
                            if not entry or entry['item_id'] != _get(event, 'item_id'):
                                host = True
                            else:
                                entry['arguments'] += _get(event, 'delta') or ''
                        if kind == 'response.function_call_arguments.done':
                            entry = calls.get(_get(event, 'output_index'))
                            if not entry or entry['item_id'] != _get(event, 'item_id') or entry['arguments'] != _get(event, 'arguments'):
                                host = True
                        if kind in ('response.completed', 'response.failed', 'response.incomplete'):
                            response = _get(event, 'response')
                            response_id = _get(response, 'id') or response_id
                            finish = _get(response, 'status')
                    if host:
                        if completed:
                            if chat:
                                has_tool = bool(choices and _get(_get(choices[0], 'delta'), 'tool_calls'))
                            else:
                                has_tool = (_get(event, 'type') == 'response.output_item.added' and
                                            _get(_get(event, 'item'), 'type') == 'function_call')
                            if has_tool:
                                remember(SimpleNamespace(id=response_id))
                                self._transferred = True
                                raise ToolHandoff(_sync_chain(events, self._current, remember), current, list(completed))
                        yield from events
                        events.clear()
                if host:
                    if completed and finish != ('stop' if chat else 'completed'):
                        raise ToolHandoff([], current, list(completed))
                    if chat:
                        remember(SimpleNamespace(id=response_id, choices=[SimpleNamespace(message=SimpleNamespace(tool_calls=[SimpleNamespace(id=c.get('id')) for c in calls.values()]))]))
                    elif response:
                        remember(response)
                    return
                ordered = [calls[k] for k in sorted(calls)]
                valid_finish = finish == ('tool_calls' if chat else 'completed')
                internal = ordered and all(c['id'] and c['name'] in enabled and (not chat or c['type'] == 'function') for c in ordered)
                if not chat and internal:
                    output = _get(response, 'output', []) or []
                    final_calls = [_get(item, 'call_id') for item in output if _get(item, 'type') == 'function_call']
                    internal = final_calls == [c['id'] for c in ordered] and all(
                        index < len(output) and _get(output[index], 'type') == 'function_call' and
                        _get(output[index], 'id') == call['item_id'] and _get(output[index], 'call_id') == call['id'] and
                        _get(output[index], 'name') == call['name'] and _get(output[index], 'arguments') == call['arguments']
                        for index, call in calls.items())
                if not internal or not valid_finish or current.get('tool_choice') not in (None, 'auto'):
                    if completed and (ordered or finish != ('stop' if chat else 'completed')):
                        raise ToolHandoff(_sync_chain(events, None, remember), current, list(completed))
                    if chat:
                        remember(SimpleNamespace(id=response_id, choices=[SimpleNamespace(message=SimpleNamespace(tool_calls=[SimpleNamespace(id=c.get('id')) for c in calls.values()]))]))
                    elif response:
                        remember(response)
                    yield from events
                    return
                if turn == 4:
                    raise RuntimeError('CoSens tool limit exceeded: 4 turns')
                ids = [c['id'] for c in ordered]
                if len(set(ids)) != len(ids) or any(id in used for id in ids):
                    raise ValueError('invalid or duplicate tool call ID')
                args = [json.loads(c['arguments']) for c in ordered]
                for call, arg in zip(ordered, args):
                    validate(call['name'], arg)
                if any(c['name'] == 'cosens_recipe_get' for c in ordered) and any(c['name'] == 'cosens_execution_create' and 'recipe_id' in arg for c, arg in zip(ordered, args)):
                    raise ValueError('Recipe read and baseline learning cannot occur in the same tool batch')
                used.update(ids)
                outputs = []
                for call, arg in zip(ordered, args):
                    try:
                        result = _run(dispatch(call['name'], arg, response_id, call['id']))
                    except (asyncio.CancelledError, KeyboardInterrupt) as exc:
                        raise ToolCancelled(list(completed), call['id']) from exc
                    except Exception as exc:
                        raise ToolBatchError(list(completed), call['id']) from exc
                    receipt = {'call_id': call['id'], 'result': result}
                    completed.append(receipt)
                    encoded = json.dumps(result, ensure_ascii=False)
                    receipt.pop('result')
                    receipt['output'] = encoded
                    outputs.append(encoded)
                if chat:
                    message = {'role': 'assistant', 'content': None, 'tool_calls': [{'id': c['id'], 'type': 'function', 'function': {'name': c['name'], 'arguments': c['arguments']}} for c in ordered]}
                    current = {**current, 'messages': [*current['messages'], message, *[{'role': 'tool', 'tool_call_id': c['id'], 'content': out} for c, out in zip(ordered, outputs)]]}
                else:
                    prior = current.get('input', [])
                    if isinstance(prior, str):
                        prior = [{'role': 'user', 'content': prior}]
                    current = {**current, 'input': [*prior, *[_plain(item) for item in _get(response, 'output', [])], *[{'type': 'function_call_output', 'call_id': c['id'], 'output': out} for c, out in zip(ordered, outputs)]]}
                self._current.close()
                self._current = create(current)
                if inspect.isawaitable(self._current):
                    raise TypeError('synchronous streaming requires a synchronous client')
            except (ToolHandoff, ToolBatchError, ToolCancelled):
                raise
            except Exception as exc:
                if completed:
                    raise ToolBatchError(list(completed)) from exc
                raise


class _async_chain:
    def __init__(self, events, stream, remember=None):
        self._remember = remember
        self._events = iter(events)
        self._stream = stream
        self._closed = False

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._closed:
            raise StopAsyncIteration
        try:
            event = next(self._events)
            if self._remember: _remember_event(event, self._remember)
            return event
        except StopIteration:
            pass
        if self._stream is None:
            await self.aclose()
            raise StopAsyncIteration
        try:
            event = await self._stream.__anext__()
            if self._remember: _remember_event(event, self._remember)
            return event
        except BaseException:
            await self.aclose()
            raise

    async def aclose(self):
        if not self._closed:
            if self._stream is not None:
                await self._stream.close()
            self._closed = True


class AsyncStream:
    def __init__(self, first, request, create, dispatch, enabled, validate, remember):
        self._current = first
        self._iterator = self._iterate(request, create, dispatch, enabled, validate, remember)
        self._closed = False
        self._transferred = False

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self._iterator.__anext__()

    async def close(self):
        if not self._closed:
            await self._iterator.aclose()
            if not self._transferred:
                await self._current.close()
            self._closed = True

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        await self.close()

    def __getattr__(self, name):
        return getattr(self._current, name)

    async def _iterate(self, request, create, dispatch, enabled, validate, remember):
        current = dict(request)
        chat = 'messages' in current
        completed = []
        used = set()
        for turn in range(5):
            events, calls = [], {}
            response, response_id, finish, host = None, None, None, False
            try:
                async for event in self._current:
                    if host:
                        if chat:
                            response_id = _get(event, 'id') or response_id
                            for choice in _get(event, 'choices', []) or []:
                                finish = _get(choice, 'finish_reason') or finish
                                for call in _get(_get(choice, 'delta'), 'tool_calls', []) or []:
                                    index, identifier = _get(call, 'index'), _get(call, 'id')
                                    if isinstance(index, int) and identifier:
                                        calls.setdefault(index, {})['id'] = identifier
                        elif _get(event, 'type') in ('response.completed', 'response.failed', 'response.incomplete'):
                            response = _get(event, 'response')
                            finish = _get(response, 'status')
                        if completed:
                            if chat:
                                choices = _get(event, 'choices', []) or []
                                has_tool = any(_get(_get(c, 'delta'), 'tool_calls') for c in choices)
                            else:
                                has_tool = (_get(event, 'type') == 'response.output_item.added' and
                                            _get(_get(event, 'item'), 'type') == 'function_call')
                            if has_tool:
                                self._transferred = True
                                remember(SimpleNamespace(id=response_id))
                                raise ToolHandoff(_async_chain([event], self._current, remember), current, list(completed))
                        yield event
                        continue
                    events.append(event)
                    if chat:
                        response_id = _get(event, 'id') or response_id
                        choices = _get(event, 'choices', []) or []
                        if len(choices) > 1 or (choices and _get(choices[0], 'index') != 0):
                            host = True
                        elif choices:
                            choice = choices[0]
                            delta = _get(choice, 'delta')
                            if _get(delta, 'content') or _get(delta, 'refusal'):
                                host = True
                            for call in _get(delta, 'tool_calls', []) or []:
                                index = _get(call, 'index')
                                if not isinstance(index, int):
                                    host = True
                                    continue
                                entry = calls.setdefault(index, {'id': None, 'name': '', 'arguments': '', 'type': None})
                                identifier = _get(call, 'id')
                                if identifier and entry['id'] and identifier != entry['id']:
                                    host = True
                                entry['id'] = identifier or entry['id']
                                entry['type'] = _get(call, 'type') or entry['type']
                                fn = _get(call, 'function')
                                entry['name'] += _get(fn, 'name') or ''
                                entry['arguments'] += _get(fn, 'arguments') or ''
                            finish = _get(choice, 'finish_reason') or finish
                    else:
                        kind = _get(event, 'type')
                        if kind in ('response.output_text.delta', 'response.refusal.delta') and _get(event, 'delta'):
                            host = True
                        if kind == 'response.created':
                            response_id = _get(_get(event, 'response'), 'id')
                        if kind in ('response.output_item.added', 'response.output_item.done'):
                            item = _get(event, 'item')
                            index = _get(event, 'output_index')
                            if _get(item, 'type') == 'function_call':
                                entry = calls.setdefault(index, {'id': None, 'item_id': None, 'name': '', 'arguments': ''})
                                item_id, call_id = _get(item, 'id'), _get(item, 'call_id')
                                if (entry['item_id'] and item_id != entry['item_id']) or (entry['id'] and call_id != entry['id']):
                                    host = True
                                entry['item_id'], entry['id'] = item_id, call_id
                                entry['name'] = _get(item, 'name') or entry['name']
                                if kind.endswith('.done') and _get(item, 'arguments') != entry['arguments']:
                                    host = True
                            elif _get(item, 'type') not in ('reasoning', 'message'):
                                host = True
                        if kind == 'response.function_call_arguments.delta':
                            entry = calls.get(_get(event, 'output_index'))
                            if not entry or entry['item_id'] != _get(event, 'item_id'):
                                host = True
                            else:
                                entry['arguments'] += _get(event, 'delta') or ''
                        if kind == 'response.function_call_arguments.done':
                            entry = calls.get(_get(event, 'output_index'))
                            if not entry or entry['item_id'] != _get(event, 'item_id') or entry['arguments'] != _get(event, 'arguments'):
                                host = True
                        if kind in ('response.completed', 'response.failed', 'response.incomplete'):
                            response = _get(event, 'response')
                            response_id = _get(response, 'id') or response_id
                            finish = _get(response, 'status')
                    if host:
                        if completed:
                            if chat:
                                has_tool = bool(choices and _get(_get(choices[0], 'delta'), 'tool_calls'))
                            else:
                                has_tool = (_get(event, 'type') == 'response.output_item.added' and
                                            _get(_get(event, 'item'), 'type') == 'function_call')
                            if has_tool:
                                self._transferred = True
                                remember(SimpleNamespace(id=response_id))
                                raise ToolHandoff(_async_chain(events, self._current, remember), current, list(completed))
                        for buffered in events:
                            yield buffered
                        events.clear()
                if host:
                    if completed and finish != ('stop' if chat else 'completed'):
                        raise ToolHandoff(_async_chain([], None), current, list(completed))
                    if chat:
                        remember(SimpleNamespace(id=response_id, choices=[SimpleNamespace(message=SimpleNamespace(tool_calls=[SimpleNamespace(id=c.get('id')) for c in calls.values()]))]))
                    elif response:
                        remember(response)
                    return
                ordered = [calls[k] for k in sorted(calls)]
                valid_finish = finish == ('tool_calls' if chat else 'completed')
                internal = ordered and all(c['id'] and c['name'] in enabled and (not chat or c['type'] == 'function') for c in ordered)
                if not chat and internal:
                    output = _get(response, 'output', []) or []
                    final_calls = [_get(item, 'call_id') for item in output if _get(item, 'type') == 'function_call']
                    internal = final_calls == [c['id'] for c in ordered] and all(
                        index < len(output) and _get(output[index], 'type') == 'function_call' and
                        _get(output[index], 'id') == call['item_id'] and _get(output[index], 'call_id') == call['id'] and
                        _get(output[index], 'name') == call['name'] and _get(output[index], 'arguments') == call['arguments']
                        for index, call in calls.items())
                if not internal or not valid_finish or current.get('tool_choice') not in (None, 'auto'):
                    if completed and (ordered or finish != ('stop' if chat else 'completed')):
                        raise ToolHandoff(_async_chain(events, None, remember), current, list(completed))
                    if chat:
                        remember(SimpleNamespace(id=response_id, choices=[SimpleNamespace(message=SimpleNamespace(tool_calls=[SimpleNamespace(id=c.get('id')) for c in calls.values()]))]))
                    elif response:
                        remember(response)
                    for buffered in events:
                        yield buffered
                    return
                if turn == 4:
                    raise RuntimeError('CoSens tool limit exceeded: 4 turns')
                ids = [c['id'] for c in ordered]
                if len(set(ids)) != len(ids) or any(id in used for id in ids):
                    raise ValueError('invalid or duplicate tool call ID')
                args = [json.loads(c['arguments']) for c in ordered]
                for call, arg in zip(ordered, args):
                    validate(call['name'], arg)
                if any(c['name'] == 'cosens_recipe_get' for c in ordered) and any(c['name'] == 'cosens_execution_create' and 'recipe_id' in arg for c, arg in zip(ordered, args)):
                    raise ValueError('Recipe read and baseline learning cannot occur in the same tool batch')
                used.update(ids)
                outputs = []
                for call, arg in zip(ordered, args):
                    try:
                        result = await dispatch(call['name'], arg, response_id, call['id'])
                    except (asyncio.CancelledError, KeyboardInterrupt) as exc:
                        raise ToolCancelled(list(completed), call['id']) from exc
                    except Exception as exc:
                        raise ToolBatchError(list(completed), call['id']) from exc
                    receipt = {'call_id': call['id'], 'result': result}
                    completed.append(receipt)
                    encoded = json.dumps(result, ensure_ascii=False)
                    receipt.pop('result')
                    receipt['output'] = encoded
                    outputs.append(encoded)
                if chat:
                    message = {'role': 'assistant', 'content': None, 'tool_calls': [{'id': c['id'], 'type': 'function', 'function': {'name': c['name'], 'arguments': c['arguments']}} for c in ordered]}
                    current = {**current, 'messages': [*current['messages'], message, *[{'role': 'tool', 'tool_call_id': c['id'], 'content': out} for c, out in zip(ordered, outputs)]]}
                else:
                    prior = current.get('input', [])
                    if isinstance(prior, str):
                        prior = [{'role': 'user', 'content': prior}]
                    current = {**current, 'input': [*prior, *[_plain(item) for item in _get(response, 'output', [])], *[{'type': 'function_call_output', 'call_id': c['id'], 'output': out} for c, out in zip(ordered, outputs)]]}
                await self._current.close()
                self._current = await create(current)
            except asyncio.CancelledError as exc:
                if completed and not isinstance(exc, ToolCancelled):
                    raise ToolCancelled(list(completed)) from exc
                raise
            except (ToolHandoff, ToolBatchError):
                raise
            except Exception as exc:
                if completed:
                    raise ToolBatchError(list(completed)) from exc
                raise
