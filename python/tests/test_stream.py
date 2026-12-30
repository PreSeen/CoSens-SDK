"""Streaming regressions using the OpenAI client's SSE parser."""
import json

import httpx
import pytest
from openai import APIConnectionError, OpenAI

from cosens.wrapper import Scope, cosens


def sse(events, responses):
    return ''.join((f'event: {event["type"]}\n' if responses else '') +
                   'data: ' + json.dumps(event) + '\n\n' for event in events) + 'data: [DONE]\n\n'


def chat_chunk(delta, finish=None):
    return {'id': 'resp-1', 'object': 'chat.completion.chunk', 'created': 1, 'model': 'test',
            'choices': [{'index': 0, 'delta': delta, 'finish_reason': finish}]}


def response_events():
    item = {'type': 'function_call', 'id': 'item-1', 'call_id': 'call-1',
            'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}', 'status': 'completed'}
    return [
        {'type': 'response.created', 'sequence_number': 0, 'response': {'id': 'resp-1', 'object': 'response', 'created_at': 1, 'model': 'test', 'status': 'in_progress', 'output': [], 'parallel_tool_calls': True, 'tool_choice': 'auto', 'tools': []}},
        {'type': 'response.output_item.added', 'sequence_number': 1, 'output_index': 0, 'item': {**item, 'arguments': '', 'status': 'in_progress'}},
        {'type': 'response.function_call_arguments.delta', 'sequence_number': 2, 'item_id': 'item-1', 'output_index': 0, 'delta': '{"recipe_'},
        {'type': 'response.function_call_arguments.delta', 'sequence_number': 3, 'item_id': 'item-1', 'output_index': 0, 'delta': 'id":"r"}'},
        {'type': 'response.function_call_arguments.done', 'sequence_number': 4, 'item_id': 'item-1', 'output_index': 0, 'arguments': item['arguments']},
        {'type': 'response.output_item.done', 'sequence_number': 5, 'output_index': 0, 'item': item},
        {'type': 'response.completed', 'sequence_number': 6, 'response': {'id': 'resp-1', 'object': 'response', 'created_at': 1, 'model': 'test', 'status': 'completed', 'output': [item], 'parallel_tool_calls': True, 'tool_choice': 'auto', 'tools': []}},
    ]


@pytest.mark.parametrize('mode', ['responses', 'chat'])
@pytest.mark.parametrize('early_close', [True, False])
def test_split_tool_arguments_continue_with_native_stream(monkeypatch, mode, early_close):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn):
        return args, kwargs, None
    dispatched = []
    async def dispatch(name, args, scope):
        dispatched.append((name, args, scope._response_id, scope._call_id))
        return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    requests = []
    def handler(request):
        body = json.loads(request.content)
        requests.append(body)
        if len(requests) == 1:
            if mode == 'responses':
                events = response_events()
            else:
                events = [chat_chunk({'role': 'assistant', 'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_'}}]}),
                          chat_chunk({'tool_calls': [{'index': 0, 'function': {'arguments': 'id":"r"}'}}]}),
                          chat_chunk({}, 'tool_calls')]
        else:
            events = ([{'type': 'response.output_text.delta', 'sequence_number': 0, 'item_id': 'message-1', 'output_index': 0, 'content_index': 0, 'delta': 'done'}, {'type': 'response.completed', 'sequence_number': 1, 'response': {'id': 'resp-2', 'object': 'response', 'created_at': 1, 'model': 'test', 'status': 'completed', 'output': [], 'parallel_tool_calls': True, 'tool_choice': 'auto', 'tools': []}}] if mode == 'responses' else
                      [chat_chunk({'content': 'done'}), chat_chunk({}, 'stop')])
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, mode == 'responses'))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    client = cosens(native, region='US')
    if mode == 'responses':
        stream = client.responses.create(model='test', input='hello', stream=True)
    else:
        stream = client.chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
    result = [next(stream)] if early_close else list(stream)
    stream.close()
    assert stream.completed[0]['call_id'] == 'call-1'
    assert dispatched == [('cosens_recipe_get', {'recipe_id': 'r'}, 'resp-1', 'call-1')]
    assert len(requests) == 2
    if mode == 'responses':
        assert requests[1]['input'][-1]['call_id'] == 'call-1'
        assert any(getattr(x, 'delta', None) == 'done' for x in result)
    else:
        assert requests[1]['messages'][-1]['tool_call_id'] == 'call-1'
        assert any(x.choices[0].delta.content == 'done' for x in result)


def test_chat_mixed_batch_is_handed_to_host_without_dispatch(monkeypatch):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, (("context", "rule", "hello"), self._context_store.clock() + 300)
    async def dispatch(*args): raise AssertionError('mixed batch must stay with host')
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = [chat_chunk({'role': 'assistant', 'tool_calls': [
        {'index': 0, 'id': 'business-1', 'type': 'function', 'function': {'name': 'business', 'arguments': '{}'}},
        {'index': 1, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}),
        chat_chunk({}, 'tool_calls')]
    requests = []
    def handler(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    client = cosens(native, region='US')
    stream = client.chat.completions.create(
        model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True,
        tools=[{'type': 'function', 'function': {'name': 'business', 'parameters': {'type': 'object', 'properties': {}}}}])
    chunks = list(stream)
    calls = chunks[0].choices[0].delta.tool_calls
    assert [(c.index, c.id, c.function.name) for c in calls] == [(0, 'business-1', 'business'), (1, 'call-1', 'cosens_recipe_get')]
    assert chunks[-1].choices[0].finish_reason == 'tool_calls'
    assert len(requests) == 1
    identity = client._cosens_scope._context_scope('test-key').identity
    assert client._cosens_scope._context_store.get(identity, ['business-1', 'call-1'])[0] == 'context'


def test_chat_partial_stream_closed_without_dispatch(monkeypatch):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    executed = []
    async def dispatch(*args): executed.append(args)
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = [chat_chunk({'role': 'assistant', 'content': 'first'}),
              chat_chunk({'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_'}}]}),
              chat_chunk({'tool_calls': [{'index': 0, 'function': {'arguments': 'id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
    def handler(request):
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    stream = cosens(native, region='US').chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
    assert next(iter(stream)).choices[0].delta.content == 'first'
    stream.close()
    assert executed == []


def test_chat_internal_then_host_tool_handoff_contains_history(monkeypatch):
    from cosens.tools import ToolHandoff
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, (("context", "rule", "hello"), self._context_store.clock() + 300)
    async def dispatch(*args): return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    requests = []
    def handler(request):
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            events = [chat_chunk({'tool_calls': [{'index': 0, 'id': 'first', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
        else:
            events = [chat_chunk({'content': 'hello'}), chat_chunk({'tool_calls': [{'index': 0, 'id': 'host', 'type': 'function', 'function': {'name': 'business', 'arguments': '{}'}}]}), chat_chunk({}, 'tool_calls')]
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    client = cosens(native, region='US')
    stream = client.chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
    assert next(stream).choices[0].delta.content == 'hello'
    with pytest.raises(ToolHandoff) as caught:
        next(stream)
    assert caught.value.request['messages'][-1]['tool_call_id'] == 'first'
    assert caught.value.completed[0]['call_id'] == 'first'
    rest = list(caught.value.response)
    assert rest[0].choices[0].delta.tool_calls[0].id == 'host'
    assert rest[-1].choices[0].finish_reason == 'tool_calls'
    identity = client._cosens_scope._context_scope('test-key').identity
    assert client._cosens_scope._context_store.get(identity, ['resp-1', 'host'])[0] == 'context'


def test_cancel_during_dispatch_reports_unknown_call_id(monkeypatch):
    import asyncio
    from cosens.tools import ToolCancelled
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(*args): raise asyncio.CancelledError()
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = [chat_chunk({'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
    def handler(request): return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    stream = cosens(native, region='US').chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
    with pytest.raises(ToolCancelled) as caught:
        list(stream)
    assert caught.value.unknown_call_id == 'call-1'
    assert caught.value.completed == []


@pytest.mark.parametrize('mode', ['responses', 'chat'])
def test_unfinished_tool_stream_does_not_dispatch(monkeypatch, mode):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    executed = []
    async def dispatch(*args): executed.append(args)
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = (response_events()[:3] if mode == 'responses' else
              [chat_chunk({'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_'}}]})])
    def handler(request): return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, mode == 'responses'))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    client = cosens(native, region='US')
    stream = (client.responses.create(model='test', input='hello', stream=True) if mode == 'responses' else
              client.chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True))
    assert list(stream)
    assert executed == []


def test_transport_error_mid_tool_arguments_never_dispatches(monkeypatch):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    executed = []
    async def dispatch(*args): executed.append(args)
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    interrupted = httpx.ReadError('stream interrupted')
    class Interrupted(httpx.SyncByteStream):
        def __iter__(self):
            event = chat_chunk({'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_'}}]})
            yield ('data: ' + json.dumps(event) + '\n\n').encode()
            raise interrupted
    def handler(request): return httpx.Response(200, headers={'content-type': 'text/event-stream'}, stream=Interrupted())
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)), max_retries=0)
    stream = cosens(native, region='US').chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
    with pytest.raises((httpx.ReadError, APIConnectionError)) as caught:
        list(stream)
    # OpenAI 3.x wraps the transport failure. Require the exact injected error.
    error = caught.value
    assert (error.__cause__ if isinstance(error, APIConnectionError) else error) is interrupted
    assert executed == []


def test_unserializable_tool_result_keeps_completed_receipt(monkeypatch):
    from cosens.tools import ToolBatchError
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    result = object()
    async def dispatch(*args): return result
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = [chat_chunk({'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    stream = cosens(native, region='US').chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
    with pytest.raises(ToolBatchError) as caught:
        list(stream)
    assert caught.value.completed == [{'call_id': 'call-1', 'result': result}]
    assert caught.value.unknown_call_id is None
    assert isinstance(caught.value.__cause__, TypeError)
    assert len(requests) == 1


@pytest.mark.parametrize('mode,status', [('chat', 'length'), ('chat', None), ('responses', 'failed'), ('responses', 'incomplete'), ('responses', None)])
def test_incomplete_final_stream_after_tool_hands_back_receipts(monkeypatch, mode, status):
    from cosens.tools import ToolHandoff
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(*args): return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    requests = []
    def handler(request):
        requests.append(request)
        if len(requests) == 1:
            events = response_events() if mode == 'responses' else [chat_chunk({'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
        elif mode == 'chat':
            events = [chat_chunk({}, status)] if status else []
        else:
            response = {'id': 'resp-2', 'object': 'response', 'created_at': 1, 'model': 'test', 'status': status, 'output': [], 'parallel_tool_calls': True, 'tool_choice': 'auto', 'tools': []}
            events = [{'type': 'response.' + status, 'sequence_number': 0, 'response': response}] if status else []
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, mode == 'responses'))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    client = cosens(native, region='US')
    stream = (client.responses.create(model='test', input='hello', stream=True) if mode == 'responses' else
              client.chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True))
    with pytest.raises(ToolHandoff) as caught:
        list(stream)
    assert caught.value.completed[0]['call_id'] == 'call-1'
    assert len(requests) == 2


def test_restored_recipe_baseline_follows_new_response_id(monkeypatch):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    monkeypatch.setattr(Scope, '_prepare', prepare)
    response = {'id': 'next', 'object': 'response', 'created_at': 1, 'model': 'test', 'status': 'completed', 'output': [], 'parallel_tool_calls': True, 'tool_choice': 'auto', 'tools': []}
    def handler(request):
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse([{'type': 'response.completed', 'sequence_number': 0, 'response': response}], True))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    client = cosens(native, region='US')
    scope = client._cosens_scope
    identity = scope._context_scope('test-key').identity
    recipe = {'id': 'r', 'version_id': 'v', 'text': 'method'}
    expires = scope._recipe_store.clock() + 120
    scope._recipe_store.put(identity, ['previous'], recipe, scope._recipe_store.generation(), expires=expires)
    list(client.responses.create(model='test', input=[{'type': 'function_call_output', 'call_id': 'x', 'output': '{}'}], previous_response_id='previous', stream=True))
    assert scope._recipe_store.get_entry(identity, ['next']) == (recipe, expires)


def test_incomplete_final_stream_after_emitted_text_hands_back_receipts(monkeypatch):
    from cosens.tools import ToolHandoff
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(*args): return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    requests = []
    def handler(request):
        requests.append(request)
        events = ([chat_chunk({'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
                  if len(requests) == 1 else [chat_chunk({'content': 'partial'}), chat_chunk({}, 'length')])
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    stream = cosens(native, region='US').chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
    assert next(stream).choices[0].delta.content == 'partial'
    assert next(stream).choices[0].finish_reason == 'length'
    with pytest.raises(ToolHandoff) as caught:
        next(stream)
    assert caught.value.completed[0]['call_id'] == 'call-1'

@pytest.mark.parametrize('mode', ['responses', 'chat'])
@pytest.mark.parametrize('early_close', [True, False])
def test_async_native_stream_continues_and_preserves_scope(monkeypatch, mode, early_close):
    import asyncio
    from openai import AsyncOpenAI
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, (('context', 'rule', 'hello'), self._context_store.clock() + 300)
    calls, requests = [], []
    async def dispatch(name, args, scope):
        calls.append((name, args, scope._response_id, scope._call_id))
        return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    def handler(request):
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            events = response_events() if mode == 'responses' else [chat_chunk({'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_'}}]}), chat_chunk({'tool_calls': [{'index': 0, 'function': {'arguments': 'id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
        elif mode == 'responses':
            events = [{'type': 'response.output_text.delta', 'sequence_number': 0, 'item_id': 'm', 'output_index': 0, 'content_index': 0, 'delta': 'done'}, {'type': 'response.completed', 'sequence_number': 1, 'response': {'id': 'next', 'object': 'response', 'created_at': 1, 'model': 'test', 'status': 'completed', 'output': [], 'parallel_tool_calls': True, 'tool_choice': 'auto', 'tools': []}}]
        else:
            events = [chat_chunk({'content': 'done'}), chat_chunk({}, 'stop')]
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, mode == 'responses'))
    async def run():
        native = AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        client = cosens(native, region='US')
        stream = await (client.responses.create(model='test', input='hello', stream=True) if mode == 'responses' else client.chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True))
        events = [await anext(stream)] if early_close else [event async for event in stream]
        await stream.close()
        assert stream.completed[0]['call_id'] == 'call-1'
        await native.close()
        assert calls == [('cosens_recipe_get', {'recipe_id': 'r'}, 'resp-1', 'call-1')]
        assert len(requests) == 2
        assert (requests[1]['input'][-1]['call_id'] if mode == 'responses' else requests[1]['messages'][-1]['tool_call_id']) == 'call-1'
        assert any((getattr(event, 'delta', None) if mode == 'responses' else event.choices[0].delta.content) == 'done' for event in events)
        identity = client._cosens_scope._context_scope('test-key').identity
        restored = client._cosens_scope._context_store.get(identity, ['next' if mode == 'responses' else 'resp-1'])
        if early_close:
            assert restored is None
        else:
            assert restored[0] == 'context'
    asyncio.run(run())


def test_async_task_cancel_during_dispatch_preserves_receipt_and_stops(monkeypatch):
    import asyncio
    from openai import AsyncOpenAI
    from cosens.tools import ToolCancelled
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    monkeypatch.setattr(Scope, '_prepare', prepare)
    requests, calls = [], []
    async def run():
        started = asyncio.Event()
        async def dispatch(name, args, scope):
            calls.append(scope._call_id)
            if len(calls) == 1: return {'ok': True}
            started.set()
            await asyncio.Event().wait()
        monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
        events = [chat_chunk({'tool_calls': [{'index': i, 'id': f'call-{i}', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}} for i in range(2)]}), chat_chunk({}, 'tool_calls')]
        def handler(request):
            requests.append(request)
            return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))
        native = AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        stream = await cosens(native, region='US').chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
        async def consume(): return [event async for event in stream]
        task = asyncio.create_task(consume())
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError) as caught:
            await task
        # CPython 3.10 wraps cancellation subclasses at task boundaries.
        error = caught.value if isinstance(caught.value, ToolCancelled) else caught.value.__context__
        assert isinstance(error, ToolCancelled)
        assert error.completed == [{'call_id': 'call-0', 'output': '{"ok": true}'}]
        assert error.unknown_call_id == 'call-1'
        assert calls == ['call-0', 'call-1'] and len(requests) == 1
        await stream.close()
        await native.close()
    asyncio.run(run())


def test_async_mixed_handoff_partial_and_close(monkeypatch):
    import asyncio
    from openai import AsyncOpenAI
    from cosens.tools import ToolHandoff
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, (("context", "rule", "hello"), self._context_store.clock() + 300)
    monkeypatch.setattr(Scope, '_prepare', prepare)
    calls, requests = [], []
    async def dispatch(*args): calls.append(args); return {'ok': True}
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    def handler(request):
        requests.append(request)
        events = ([chat_chunk({'tool_calls': [{'index': 0, 'id': 'first', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')] if len(requests) == 1 else [chat_chunk({'content': 'partial'}), chat_chunk({'tool_calls': [{'index': 0, 'id': 'host', 'type': 'function', 'function': {'name': 'business', 'arguments': '{}'}}]}), chat_chunk({}, 'tool_calls')])
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))
    async def run():
        native = AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        client = cosens(native, region='US')
        stream = await client.chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
        assert (await stream.__anext__()).choices[0].delta.content == 'partial'
        with pytest.raises(ToolHandoff) as caught: await stream.__anext__()
        rest = [event async for event in caught.value.response]
        assert rest[0].choices[0].delta.tool_calls[0].id == 'host'
        assert caught.value.completed[0]['call_id'] == 'first'
        assert len(calls) == 1 and len(requests) == 2
        identity = client._cosens_scope._context_scope('test-key').identity
        assert client._cosens_scope._context_store.get(identity, ['resp-1', 'host'])[0] == 'context'
        await stream.close()
        await native.close()
    asyncio.run(run())


@pytest.mark.parametrize('mode', ['responses', 'chat'])
def test_async_incomplete_never_dispatches_and_close(monkeypatch, mode):
    import asyncio
    from openai import AsyncOpenAI
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    calls = []
    async def dispatch(*args): calls.append(args)
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = response_events()[:3] if mode == 'responses' else [chat_chunk({'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_'}}]})]
    def handler(request): return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, mode == 'responses'))
    async def run():
        native = AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        client = cosens(native, region='US')
        stream = await (client.responses.create(model='test', input='hello', stream=True) if mode == 'responses' else client.chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True))
        assert [event async for event in stream]
        await stream.close()
        assert not calls
        await native.close()
    asyncio.run(run())


def test_async_stream_close_after_first_text_stops_consumption(monkeypatch):
    import asyncio
    from openai import AsyncOpenAI
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    calls, closed = [], []
    async def dispatch(*args): calls.append(args)
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    class Body(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield ('data: ' + json.dumps(chat_chunk({'content': 'first'})) + '\n\n').encode()
            yield ('data: ' + json.dumps(chat_chunk({'tool_calls': [{'index': 0, 'id': 'call', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]})) + '\n\n').encode()
            yield ('data: ' + json.dumps(chat_chunk({}, 'tool_calls')) + '\n\n').encode()
        async def aclose(self): closed.append(True)
    def handler(request): return httpx.Response(200, headers={'content-type': 'text/event-stream'}, stream=Body())
    async def run():
        native = AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        stream = await cosens(native, region='US').chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
        assert (await stream.__anext__()).choices[0].delta.content == 'first'
        await stream.close()
        assert closed and not calls
        await native.close()
    asyncio.run(run())


def test_async_mixed_batch_remains_native(monkeypatch):
    import asyncio
    from openai import AsyncOpenAI
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, (('context', 'rule', 'hello'), self._context_store.clock() + 300)
    async def dispatch(*args): raise AssertionError('mixed batch dispatched')
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = [chat_chunk({'tool_calls': [{'index': i, 'id': call_id, 'type': 'function', 'function': {'name': name, 'arguments': '{}'}} for i, (call_id, name) in enumerate([('business', 'business'), ('internal', 'cosens_recipe_get')])]}), chat_chunk({}, 'tool_calls')]
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))
    async def run():
        native = AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        client = cosens(native, region='US')
        stream = await client.chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
        chunks = [event async for event in stream]
        assert [call.id for call in chunks[0].choices[0].delta.tool_calls] == ['business', 'internal']
        assert chunks[-1].choices[0].finish_reason == 'tool_calls' and len(requests) == 1
        identity = client._cosens_scope._context_scope('test-key').identity
        assert client._cosens_scope._context_store.get(identity, ['business', 'internal'])[0] == 'context'
        await stream.close()
        await native.close()
    asyncio.run(run())


def test_async_handoff_close_during_buffered_events_closes_native():
    import asyncio
    from cosens.stream import _async_chain
    async def run():
        class Native:
            closed = False
            def __aiter__(self): return self
            async def __anext__(self): raise StopAsyncIteration
            async def close(self): self.closed = True
        native = Native()
        handoff = _async_chain(['buffered'], native)
        assert await handoff.__anext__() == 'buffered'
        await handoff.aclose()
        assert native.closed
    asyncio.run(run())


def test_async_close_while_dispatch_running_can_be_retried(monkeypatch):
    import asyncio
    from openai import AsyncOpenAI
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    monkeypatch.setattr(Scope, '_prepare', prepare)
    async def run():
        started, release = asyncio.Event(), asyncio.Event()
        async def dispatch(*args):
            started.set()
            await release.wait()
            return {'ok': True}
        monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
        events = [chat_chunk({'tool_calls': [{'index': 0, 'id': 'call', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
        def handler(request): return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))
        native = AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        stream = await cosens(native, region='US').chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
        task = asyncio.create_task(stream.__anext__())
        await started.wait()
        with pytest.raises(RuntimeError, match='already running'): await stream.close()
        assert not stream._closed
        task.cancel()
        from cosens.tools import ToolCancelled
        with pytest.raises(asyncio.CancelledError) as caught:
            await task
        # CPython 3.10 wraps cancellation subclasses at task boundaries.
        error = caught.value if isinstance(caught.value, ToolCancelled) else caught.value.__context__
        assert isinstance(error, ToolCancelled)
        await stream.close()
        assert stream._closed
        await native.close()
    asyncio.run(run())


def test_async_handoff_close_before_iteration_closes_native():
    import asyncio
    from cosens.stream import _async_chain
    async def run():
        class Native:
            closed = False
            async def close(self): self.closed = True
        native = Native()
        handoff = _async_chain(['buffered'], native)
        await handoff.aclose()
        assert native.closed
        with pytest.raises(StopAsyncIteration): await handoff.__anext__()
        await handoff.aclose()
    asyncio.run(run())


def test_async_handoff_survives_stream_context_exit(monkeypatch):
    import asyncio
    from openai import AsyncOpenAI
    from cosens.tools import ToolHandoff
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(*args): return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    requests, closed = [], []
    class Body(httpx.AsyncByteStream):
        def __init__(self, events): self.events = events
        async def __aiter__(self):
            for event in self.events:
                yield ('data: ' + json.dumps(event) + '\n\n').encode()
        async def aclose(self): closed.append(True)
    def handler(request):
        requests.append(request)
        events = ([chat_chunk({'tool_calls': [{'index': 0, 'id': 'first', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')] if len(requests) == 1 else [chat_chunk({'content': 'hello'}), chat_chunk({'tool_calls': [{'index': 0, 'id': 'host', 'type': 'function', 'function': {'name': 'business', 'arguments': '{}'}}]}), chat_chunk({}, 'tool_calls')])
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, stream=Body(events))
    async def run():
        native = AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        stream = await cosens(native, region='US').chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
        with pytest.raises(ToolHandoff) as caught:
            async with stream:
                assert (await stream.__anext__()).choices[0].delta.content == 'hello'
                await stream.__anext__()
        assert len(closed) == 1
        remaining = [event async for event in caught.value.response]
        assert remaining[0].choices[0].delta.tool_calls[0].id == 'host'
        assert remaining[-1].choices[0].finish_reason == 'tool_calls'
        assert len(closed) == 2
        await native.close()
    asyncio.run(run())


@pytest.mark.parametrize('consume_all', [True, False])
def test_sync_handoff_survives_context_exit_and_close(monkeypatch, consume_all):
    from cosens.tools import ToolHandoff
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(*args): return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    requests, closed = [], []
    class Body(httpx.SyncByteStream):
        def __init__(self, events): self.events = events
        def __iter__(self):
            for event in self.events:
                yield ('data: ' + json.dumps(event) + '\n\n').encode()
        def close(self): closed.append(True)
    def handler(request):
        requests.append(request)
        events = ([chat_chunk({'tool_calls': [{'index': 0, 'id': 'first', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')] if len(requests) == 1 else [chat_chunk({'content': 'hello'}), chat_chunk({'tool_calls': [{'index': 0, 'id': 'host', 'type': 'function', 'function': {'name': 'business', 'arguments': '{}'}}]}), chat_chunk({}, 'tool_calls')])
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, stream=Body(events))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    stream = cosens(native, region='US').chat.completions.create(model='test', messages=[{'role': 'user', 'content': 'hello'}], stream=True)
    with pytest.raises(ToolHandoff) as caught:
        with stream:
            assert next(stream).choices[0].delta.content == 'hello'
            next(stream)
    assert len(closed) == 1
    assert next(caught.value.response).choices[0].delta.tool_calls[0].id == 'host'
    if consume_all:
        assert list(caught.value.response)[-1].choices[0].finish_reason == 'tool_calls'
    else:
        caught.value.response.close()
    assert len(closed) == 2
    native.close()


def test_sync_chat_mixed_stream_registers_complete_call(monkeypatch):
    import asyncio
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    dispatched = []
    async def dispatch(name, args, scope):
        dispatched.append((name, args, scope._response_id, scope._call_id))
        return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = [chat_chunk({'tool_calls': [
        {'index': 0, 'id': 'host-1', 'type': 'function', 'function': {'name': 'host', 'arguments': '{}'}},
        {'index': 1, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_'}}]}),
        chat_chunk({'tool_calls': [{'index': 1, 'function': {'arguments': 'id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(
        lambda req: httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False)))))
    client = cosens(native, region='US')
    stream = client.chat.completions.create(model='test', messages=[{'role':'user','content':'hi'}], stream=True,
        tools=[{'type':'function','function':{'name':'host','parameters':{'type':'object','properties':{}}}}])
    list(stream)
    call = {'id':'call-1', 'function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}
    assert asyncio.run(client.cosens.handle_tool_call('resp-1', call)) == {'ok': True}
    assert asyncio.run(client.cosens.handle_tool_call('resp-1', call)) == {'ok': True}
    assert dispatched == [('cosens_recipe_get', {'recipe_id':'r'}, 'resp-1', 'call-1')]
    with pytest.raises(ValueError):
        asyncio.run(client.cosens.handle_tool_call('forged', call))
    other = cosens(native, region='CN', virtual_user_id='other')
    with pytest.raises(ValueError):
        asyncio.run(other.cosens.handle_tool_call('resp-1', call))
    client._cosens_scope._handoff_store.clock = lambda: float('inf')
    with pytest.raises(ValueError):
        asyncio.run(client.cosens.handle_tool_call('resp-1', call))


@pytest.mark.parametrize('case', ['completed', 'failed', 'incomplete', 'changed_id', 'pending_call', 'missing_status'])
def test_sync_responses_mixed_stream_registers_terminal_call(monkeypatch, case):
    import asyncio
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(name, args, scope): return {'response': scope._response_id, 'call': scope._call_id}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = response_events()
    host = {'type':'function_call', 'id':'host-item', 'call_id':'host-1', 'name':'host', 'arguments':'{}', 'status':'completed'}
    events[-1]['response']['output'].append(host)
    events[-1]['type'] = 'response.' + (case if case in ('completed', 'failed', 'incomplete') else 'completed')
    if case == 'changed_id':
        events[1:1] = [{**events[0], 'response': {**events[0]['response'], 'id': 'foreign'}}, events[0]]
    if case == 'pending_call': events[-1]['response']['output'][0]['status'] = 'in_progress'
    if case == 'missing_status': del events[-1]['response']['output'][0]['status']
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(
        lambda req: httpx.Response(200, headers={'content-type':'text/event-stream'}, text=sse(events, True)))))
    client = cosens(native, region='CN')
    list(client.responses.create(model='test', input='hi', stream=True,
        tools=[{'type':'function', 'name':'host', 'parameters':{'type':'object', 'properties':{}}}]))
    call = {'call_id':'call-1', 'name':'cosens_recipe_get', 'arguments':'{"recipe_id":"r"}'}
    if case not in ('completed', 'missing_status'):
        with pytest.raises(ValueError): asyncio.run(client.cosens.handle_tool_call('resp-1', call))
        return
    assert asyncio.run(client.cosens.handle_tool_call('resp-1', call)) == {'response':'resp-1', 'call':'call-1'}
    with pytest.raises(ValueError):
        asyncio.run(client.cosens.handle_tool_call('resp-1', {**call, 'arguments':'{"recipe_id":"forged"}'}))


def test_sync_chat_partial_stream_never_registers(monkeypatch):
    import asyncio
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    monkeypatch.setattr(Scope, '_prepare', prepare)
    events = [chat_chunk({'content':'hello'}), chat_chunk({'tool_calls':[{'index':0,'id':'call-1','type':'function','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(
        lambda req: httpx.Response(200, headers={'content-type':'text/event-stream'}, text=sse(events, False)))))
    client = cosens(native, region='US')
    stream = client.chat.completions.create(model='test', messages=[{'role':'user','content':'hi'}], stream=True)
    next(stream)
    stream.close()
    with pytest.raises(ValueError):
        asyncio.run(client.cosens.handle_tool_call('resp-1', {'id':'call-1','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}))


@pytest.mark.asyncio
async def test_async_chat_mixed_stream_registers_complete_call(monkeypatch):
    from openai import AsyncOpenAI
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(name, args, scope): return {'response': scope._response_id, 'call': scope._call_id}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = [chat_chunk({'tool_calls': [
        {'index':0,'id':'host-1','type':'function','function':{'name':'host','arguments':'{}'}},
        {'index':1,'id':'call-1','type':'function','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
    native = AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(
        lambda req: httpx.Response(200, headers={'content-type':'text/event-stream'}, text=sse(events, False)))))
    client = cosens(native, region='US')
    stream = await client.chat.completions.create(model='test', messages=[{'role':'user','content':'hi'}], stream=True,
        tools=[{'type':'function','function':{'name':'host','parameters':{'type':'object','properties':{}}}}])
    async for _ in stream: pass
    call = {'id':'call-1','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}
    assert await client.cosens.handle_tool_call('resp-1', call) == {'response':'resp-1','call':'call-1'}


@pytest.mark.parametrize('reused', [False, True])
def test_sync_handoff_after_internal_round_registers_on_consumption(monkeypatch, reused):
    import asyncio
    from cosens.tools import ToolHandoff
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    executed = []
    async def dispatch(name, args, scope): executed.append(scope._call_id); return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    first = [chat_chunk({'tool_calls':[{'index':0,'id':'first','type':'function','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
    second = [chat_chunk({'content':'hello'}), chat_chunk({'tool_calls':[
        {'index':0,'id':'host','type':'function','function':{'name':'host','arguments':'{}'}},
        {'index':1,'id':'next','type':'function','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
    for e in second: e['id'] = 'resp-2'
    if reused: second[1]['choices'][0]['delta']['tool_calls'][1]['id'] = 'first'
    requests = []
    def handler(req):
        requests.append(req)
        return httpx.Response(200, headers={'content-type':'text/event-stream'}, text=sse(first if len(requests) == 1 else second, False))
    native = OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    client = cosens(native, region='US')
    stream = client.chat.completions.create(model='test', messages=[{'role':'user','content':'hi'}], stream=True,
        tools=[{'type':'function','function':{'name':'host','parameters':{'type':'object','properties':{}}}}])
    assert next(stream).choices[0].delta.content == 'hello'
    with pytest.raises(ToolHandoff) as caught: next(stream)
    call = {'id':'first' if reused else 'next','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}
    with pytest.raises(ValueError): asyncio.run(client.cosens.handle_tool_call('resp-2', call))
    assert len(list(caught.value.response)) == 2
    if reused:
        with pytest.raises(ValueError): asyncio.run(client.cosens.handle_tool_call('resp-2', call))
        assert executed == ['first']
    else:
        assert asyncio.run(client.cosens.handle_tool_call('resp-2', call)) == {'ok':True}
        assert executed == ['first','next']


@pytest.mark.asyncio
async def test_async_responses_mixed_stream_binds_handoff(monkeypatch):
    from openai import AsyncOpenAI
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(name, args, scope): return {'response':scope._response_id,'call':scope._call_id}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    events = response_events()
    events[-1]['response']['output'].append({'type':'function_call','id':'host-item','call_id':'host','name':'host','arguments':'{}','status':'completed'})
    native = AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(
        lambda req: httpx.Response(200,headers={'content-type':'text/event-stream'},text=sse(events,True)))))
    client = cosens(native, region='CN', virtual_user_id='one')
    stream = await client.responses.create(model='test',input='hi',stream=True,tools=[{'type':'function','name':'host','parameters':{'type':'object','properties':{}}}])
    async for _ in stream: pass
    assert await client.cosens.handle_tool_call('resp-1', {'call_id':'call-1','name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}) == {'response':'resp-1','call':'call-1'}
    await native.close()


@pytest.mark.asyncio
async def test_async_handoff_after_internal_round_binds_on_consumption(monkeypatch):
    from openai import AsyncOpenAI
    from cosens.tools import ToolHandoff
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    executed = []
    async def dispatch(name, args, scope): executed.append(scope._call_id); return {'ok':True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    first = [chat_chunk({'tool_calls':[{'index':0,'id':'first','type':'function','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}]}), chat_chunk({},'tool_calls')]
    second = [chat_chunk({'content':'hello'}), chat_chunk({'tool_calls':[{'index':0,'id':'next','type':'function','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}},{'index':1,'id':'host','type':'function','function':{'name':'host','arguments':'{}'}}]}), chat_chunk({},'tool_calls')]
    for e in second: e['id'] = 'resp-2'
    requests=[]
    def handler(req):
        requests.append(req)
        return httpx.Response(200,headers={'content-type':'text/event-stream'},text=sse(first if len(requests)==1 else second,False))
    native=AsyncOpenAI(api_key='test',http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    client=cosens(native,region='US')
    stream=await client.chat.completions.create(model='test',messages=[{'role':'user','content':'hi'}],stream=True,tools=[{'type':'function','function':{'name':'host','parameters':{'type':'object','properties':{}}}}])
    assert (await stream.__anext__()).choices[0].delta.content == 'hello'
    with pytest.raises(ToolHandoff) as caught: await stream.__anext__()
    call={'id':'next','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}
    with pytest.raises(ValueError): await client.cosens.handle_tool_call('resp-2',call)
    assert len([e async for e in caught.value.response]) == 2
    assert await client.cosens.handle_tool_call('resp-2',call) == {'ok':True}
    assert executed == ['first','next']
    await native.close()


def test_sync_empty_handoff_iterable_can_be_consumed_and_closed():
    from cosens.stream import _ObservedSync
    class Observer:
        def complete(self): pass
    stream = _ObservedSync([], Observer())
    assert list(stream) == []
    stream.close()


def test_sync_handoff_with_empty_remaining_stream(monkeypatch):
    from cosens.tools import ToolHandoff
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(*args): return {'ok':True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    first = [chat_chunk({'tool_calls':[{'index':0,'id':'first','type':'function','function':{'name':'cosens_recipe_get','arguments':'{"recipe_id":"r"}'}}]}), chat_chunk({},'tool_calls')]
    second = [chat_chunk({'content':'hello'}), chat_chunk({},'length')]
    requests=[]
    def handler(req):
        requests.append(req)
        return httpx.Response(200,headers={'content-type':'text/event-stream'},text=sse(first if len(requests)==1 else second,False))
    native=OpenAI(api_key='test',http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    stream=cosens(native,region='US').chat.completions.create(model='test',messages=[{'role':'user','content':'hi'}],stream=True)
    with pytest.raises(ToolHandoff) as caught: list(stream)
    assert list(caught.value.response) == []
    caught.value.response.close()


def test_handoff_remembers_each_identifier_once():
    from cosens.stream import _sync_chain
    seen = []
    events = [{"id":"a"}, {"id":"a"}, {"id":"b"}]
    assert list(_sync_chain(events, None, lambda item: seen.append(item.id))) == events
    assert seen == ["a", "b"]


def test_chat_stream_agent_submits_learning_and_resumes_with_receipt(monkeypatch):
    from cosens.rsi.cloud import CloudRSIClient
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    submitted = []
    def create_execution(self, **kwargs):
        submitted.append(kwargs)
        return {'id': 'e1', 'status': 'queued'}

    monkeypatch.setattr(CloudRSIClient, 'execution_create', create_execution)
    requests = []
    def handler(request):
        body = json.loads(request.content)
        requests.append(body)
        if len(requests) == 1:
            evidence = dict(task_summary='Report', input_text='Sales', artifact='80')
            call = {'index': 0, 'id': 'call-1', 'type': 'function',
                    'function': {'name': 'cosens_execution_create', 'arguments': json.dumps(evidence)}}
            events = [chat_chunk({'role': 'assistant', 'tool_calls': [call]}), chat_chunk({}, 'tool_calls')]
        else:
            events = [chat_chunk({'content': 'queued'}), chat_chunk({}, 'stop')]
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, False))

    with OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(handler))) as native:
        client = cosens(native, region='US', memory=False, recipes=False)
        stream = client.chat.completions.create(
            model='test', stream=True, messages=[{'role': 'user', 'content': 'Sales'},
                {'role': 'assistant', 'content': '80'}, {'role': 'user', 'content': 'Looks good.'}])
        with stream:
            assert [chunk.choices[0].delta.content for chunk in stream] == ['queued', None]
    assert len(submitted) == 1
    assert len(requests) == 2
    assert json.loads(requests[1]['messages'][-1]['content']) == {'id': 'e1', 'status': 'queued'}


@pytest.mark.asyncio
async def test_write_quota_rejection_in_sync_and_async_streams():
    from cosens import MemoryError, ToolBatchError
    from cosens.stream import AsyncStream, Stream
    from cosens.tools import validate

    name = 'cosens_memory_write'
    call = dict(index=0, id='full', type='function', function=dict(name=name, arguments='{"data":"hi"}'))
    first = [chat_chunk({'tool_calls': [call]}), chat_chunk({}, 'tool_calls')]
    cause = MemoryError('private', status=403, code='MEMORY_QUOTA_EXCEEDED')

    async def fail(*args):
        raise cause

    async def events():
        for event in first:
            yield event

    options = ({'messages': []}, lambda _: pytest.fail('unexpected continuation'), fail, {name}, validate, lambda _: None)
    with pytest.raises(ToolBatchError) as sync:
        list(Stream(iter(first), *options))
    with pytest.raises(ToolBatchError) as asynchronous:
        [event async for event in AsyncStream(events(), *options)]
    for error in (sync.value, asynchronous.value):
        assert error.__cause__ is cause
        assert error.unknown_call_id is None and error.completed == []
        assert error.rejected['call_id'] == 'full'
        assert error.rejected['code'] == 'MEMORY_QUOTA_EXCEEDED'


class _AsyncEvents:
    def __init__(self, chunks):
        self.chunks = chunks

    async def __aiter__(self):
        for chunk in self.chunks:
            yield chunk

    async def close(self):
        pass


@pytest.mark.asyncio
@pytest.mark.parametrize('mode', ['chat', 'responses'])
@pytest.mark.parametrize('asynchronous', [False, True])
@pytest.mark.parametrize('prior', [False, True])
async def test_stream_checks_all_write_ids_before_dispatch(mode, asynchronous, prior):
    from cosens import ToolBatchError
    from cosens.stream import AsyncStream, Stream
    from cosens.tools import validate

    name = 'cosens_memory_write'
    arguments = '{"data":"hi"}'
    writes = []

    def batch(*ids):
        if mode == 'chat':
            calls = [dict(index=i, id=cid, type='function', function=dict(name=name, arguments=arguments))
                     for i, cid in enumerate(ids)]
            yield chat_chunk({'tool_calls': calls}, 'tool_calls')
            return
        items = [dict(type='function_call', id=f'item-{i}', call_id=cid, name=name, arguments=arguments)
                 for i, cid in enumerate(ids)]
        for i, item in enumerate(items):
            yield dict(type='response.output_item.added', output_index=i, item={**item, 'arguments': ''})
            yield dict(type='response.function_call_arguments.delta', output_index=i, item_id=item['id'], delta=arguments)
            yield dict(type='response.output_item.done', output_index=i, item=item)
        yield dict(type='response.completed', response=dict(id='r', status='completed', output=items))

    async def dispatch(name, args, response_id, call_id):
        writes.append(call_id)
        return {'ok': True}

    rounds = iter(([batch('saved')] if prior else []) + [batch('valid', 19)])
    request = {'messages': []} if mode == 'chat' else {'input': []}
    options = (dispatch, {name}, validate, lambda _: None)

    async def create_async(_):
        return _AsyncEvents(next(rounds))

    with pytest.raises(ToolBatchError if prior else ValueError) as caught:
        if asynchronous:
            stream = AsyncStream(_AsyncEvents(next(rounds)), request, create_async, *options)
            [event async for event in stream]
        else:
            list(Stream(next(rounds), request, lambda _: next(rounds), *options))
    assert writes == (['saved'] if prior else [])
    error = caught.value
    if prior:
        assert [receipt['call_id'] for receipt in error.completed] == ['saved']
        assert error.unknown_call_id is None and error.rejected is None
        error = error.__cause__
    assert isinstance(error, ValueError) and str(error) == 'invalid or duplicate tool call ID'


@pytest.mark.asyncio
async def test_memory_validation_result_in_sync_and_async_streams():
    from cosens.stream import AsyncStream, Stream
    from cosens.tools import validate

    name = 'cosens_memory_get'
    call = dict(index=0, id='call', type='function', function=dict(name=name, arguments='{}'))
    first = [chat_chunk({'tool_calls': [call]}), chat_chunk({}, 'tool_calls')]
    final = [chat_chunk({'content': 'ok'}), chat_chunk({}, 'stop')]

    def create(request):
        assert json.loads(request['messages'][-1]['content']) == {
            'error': 'invalid_tool_arguments', 'tool': name, 'path': '$.uuid', 'received': 'missing'}
        return (event for event in final)

    async def create_async(request):
        return _AsyncEvents(create(request))

    async def unexpected(*args):
        pytest.fail('invalid call dispatched')

    options = (unexpected, {name}, validate, lambda _: None)
    assert list(Stream((event for event in first), {'messages': []}, create, *options)) == final
    stream = AsyncStream(_AsyncEvents(first), {'messages': []}, create_async, *options)
    assert [chunk async for chunk in stream] == final
