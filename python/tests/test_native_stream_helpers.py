import asyncio
import json

import httpx
import pytest
import openai

from cosens import cosens
from test_stream import sse, chat_chunk, response_events


@pytest.mark.parametrize('async_client', [False, True])
@pytest.mark.parametrize('mode', ['chat', 'responses'])
@pytest.mark.parametrize('choice', [None, 'auto', 'none'])
def test_native_stream_helper_tool_rounds(monkeypatch, async_client, mode, choice):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    calls, service_calls = [], []
    def model(request):
        calls.append(json.loads(request.content))
        if len(calls) == 1:
            events = response_events() if mode == 'responses' else [
                chat_chunk({'role': 'assistant', 'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}),
                chat_chunk({}, 'tool_calls')]
        elif mode == 'chat':
            events = [chat_chunk({'role': 'assistant', 'content': 'done'}), chat_chunk({}, 'stop')]
        else:
            response = {'id': 'resp-2', 'object': 'response', 'created_at': 1, 'model': 'test', 'status': 'completed', 'output': [], 'parallel_tool_calls': True, 'tool_choice': 'auto', 'tools': []}
            events = [{'type': 'response.created', 'sequence_number': 0, 'response': {**response, 'status': 'in_progress'}}, {'type': 'response.completed', 'sequence_number': 1, 'response': response}]
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, mode == 'responses'))
    async def service(request):
        service_calls.append(request.url.path)
        return httpx.Response(200, json={'id': 'r'} if request.url.path.endswith('/r') else [])
    original_async = httpx.AsyncClient
    async def run():
        if async_client:
            async def async_model(request): return model(request)
            native = openai.AsyncOpenAI(api_key='model', http_client=original_async(transport=httpx.MockTransport(async_model)))
        else:
            native = openai.OpenAI(api_key='model', http_client=httpx.Client(transport=httpx.MockTransport(model)))
        client = cosens(native, region='US', memory=False, recipes=True, learning=False)
        monkeypatch.setattr(httpx, 'AsyncClient', lambda **kwargs: original_async(transport=httpx.MockTransport(service), **kwargs))
        kwargs = {'model': 'test', **({'messages': [{'role': 'user', 'content': 'hello'}]} if mode == 'chat' else {'input': 'hello'})}
        if choice is not None: kwargs['tool_choice'] = choice
        endpoint = client.chat.completions if mode == 'chat' else client.responses
        manager = endpoint.stream(**kwargs)
        assert calls == []
        if async_client:
            async with manager as stream:
                events = [e async for e in stream]
            await native.close()
        else:
            with manager as stream:
                events = list(stream)
            native.close()
        assert len(calls) == (1 if choice == 'none' else 2)
        assert sum(path.endswith('/r') for path in service_calls) == (0 if choice == 'none' else 1)
        if choice is not None: assert calls[0]['tool_choice'] == choice
        if choice != 'none':
            assert (calls[1]['messages'][-1]['tool_call_id'] if mode == 'chat' else calls[1]['input'][-1]['call_id']) == 'call-1'
        assert events
    asyncio.run(run())

@pytest.mark.parametrize('async_client', [False, True])
def test_native_helper_mixed_tools_and_early_close(monkeypatch, async_client):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    model_calls, service_calls = [], []
    mixed = [chat_chunk({'role': 'assistant', 'tool_calls': [
        {'index': 0, 'id': 'host', 'type': 'function', 'function': {'name': 'host_tool', 'arguments': '{}'}},
        {'index': 1, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
    def model(request):
        model_calls.append(json.loads(request.content))
        events = mixed if len(model_calls) == 1 else [chat_chunk({'role': 'assistant', 'content': 'hello'}), *mixed]
        return httpx.Response(200, headers={'content-type':'text/event-stream'}, text=sse(events, False))
    async def service(request):
        service_calls.append(request.url.path)
        return httpx.Response(200, json={'id':'r'} if request.url.path.endswith('/r') else [])
    original_async = httpx.AsyncClient
    async def run():
        if async_client:
            async def amodel(request): return model(request)
            native = openai.AsyncOpenAI(api_key='model', http_client=original_async(transport=httpx.MockTransport(amodel)))
        else:
            native = openai.OpenAI(api_key='model', http_client=httpx.Client(transport=httpx.MockTransport(model)))
        client = cosens(native, region='US', memory=False, recipes=True, learning=False)
        monkeypatch.setattr(httpx, 'AsyncClient', lambda **kwargs: original_async(transport=httpx.MockTransport(service), **kwargs))
        def manager(): return client.chat.completions.stream(model='test', messages=[{'role':'user','content':'hello'}])
        if async_client:
            async with manager() as stream:
                events = [event async for event in stream]
                completion = await stream.get_final_completion()
        else:
            with manager() as stream:
                events = list(stream)
                completion = stream.get_final_completion()
        assert events and len(model_calls) == 1
        assert not any(path.endswith('/r') for path in service_calls)
        call = completion.choices[0].message.tool_calls[1]
        await client.cosens.handle_tool_call(completion.id, call)
        await client.cosens.handle_tool_call(completion.id, call)
        assert sum(path.endswith('/r') for path in service_calls) == 1
        if async_client:
            async with manager() as stream:
                async for event in stream:
                    if event.type == 'content.delta': break
            await native.close()
        else:
            with manager() as stream:
                for event in stream:
                    if event.type == 'content.delta': break
            native.close()
        assert len(model_calls) == 2
        assert sum(path.endswith('/r') for path in service_calls) == 1
    asyncio.run(run())

@pytest.mark.parametrize('async_client', [False, True])
def test_streaming_response_leaves_body_unread_until_host_reads(monkeypatch, async_client):
    reads = []
    class SyncBody(httpx.SyncByteStream):
        def __iter__(self):
            reads.append('read')
            yield b'{"id":"response"}'
    class AsyncBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            reads.append('read')
            yield b'{"id":"response"}'
    async def run():
        if async_client:
            async def handler(request): return httpx.Response(200, stream=AsyncBody())
            native = openai.AsyncOpenAI(api_key='model', http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        else:
            native = openai.OpenAI(api_key='model', http_client=httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(200, stream=SyncBody()))))
        client = cosens(native, region='US', memory=False, recipes=False, learning=False)
        if async_client:
            async with client.responses.with_streaming_response.create(model='m', input='hello') as response:
                assert reads == []
                await response.read()
            await native.close()
        else:
            with client.responses.with_streaming_response.create(model='m', input='hello') as response:
                assert reads == []
                response.read()
            native.close()
        assert reads == ['read']
    asyncio.run(run())


def test_async_native_helper_cancellation_during_tool_dispatch(monkeypatch):
    from cosens.tools import ToolCancelled
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    original_async = httpx.AsyncClient
    async def run():
        started = asyncio.Event()
        requests = []
        async def model(request):
            requests.append(json.loads(request.content))
            events = [chat_chunk({'role': 'assistant', 'tool_calls': [{'index': 0, 'id': 'call-1', 'type': 'function', 'function': {'name': 'cosens_recipe_get', 'arguments': '{"recipe_id":"r"}'}}]}), chat_chunk({}, 'tool_calls')]
            return httpx.Response(200, headers={'content-type':'text/event-stream'}, text=sse(events, False))
        async def service(request):
            if request.url.path.endswith('/r'):
                started.set()
                await asyncio.Event().wait()
            return httpx.Response(200, json=[])
        native = openai.AsyncOpenAI(api_key='model', http_client=original_async(transport=httpx.MockTransport(model)))
        client = cosens(native, region='US', memory=False, recipes=True, learning=False)
        monkeypatch.setattr(httpx, 'AsyncClient', lambda **kwargs: original_async(transport=httpx.MockTransport(service), **kwargs))
        async def consume():
            async with client.chat.completions.stream(model='test', messages=[{'role':'user','content':'hello'}]) as stream:
                return [event async for event in stream]
        task = asyncio.create_task(consume())
        await asyncio.wait_for(started.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError) as caught:
            await task
        # CPython 3.10 wraps cancellation subclasses at task boundaries.
        error = caught.value if isinstance(caught.value, ToolCancelled) else caught.value.__context__
        assert isinstance(error, ToolCancelled)
        assert error.unknown_call_id == 'call-1'
        assert error.completed == []
        assert len(requests) == 1
        await native.close()
    asyncio.run(run())

@pytest.mark.parametrize('async_client', [False, True])
def test_responses_stream_retrieve_passes_through_without_enrichment(monkeypatch, async_client):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    requests = []
    response = {'id': 'resp-1', 'object': 'response', 'created_at': 1, 'model': 'test', 'status': 'completed', 'output': [], 'parallel_tool_calls': True, 'tool_choice': 'auto', 'tools': []}
    events = [{'type': 'response.created', 'sequence_number': 0, 'response': {**response, 'status': 'in_progress'}}, {'type': 'response.completed', 'sequence_number': 1, 'response': response}]
    def model(request):
        requests.append(request)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=sse(events, True))
    original_async = httpx.AsyncClient
    async def run():
        if async_client:
            async def amodel(request): return model(request)
            native = openai.AsyncOpenAI(api_key='model', http_client=original_async(transport=httpx.MockTransport(amodel)))
        else:
            native = openai.OpenAI(api_key='model', http_client=httpx.Client(transport=httpx.MockTransport(model)))
        client = cosens(native, region='US')
        def unexpected_service(**kwargs):
            raise AssertionError('retrieval must not query CoSens')
        monkeypatch.setattr(httpx, 'AsyncClient', unexpected_service)
        manager = client.responses.stream(response_id='resp-1')
        assert requests == []
        assert 'retrieve' in client._cosens_scope.last_diagnostic
        if async_client:
            async with manager as stream:
                received = [event.type async for event in stream]
            await native.close()
        else:
            with manager as stream:
                received = [event.type for event in stream]
            native.close()
        assert received == ['response.created', 'response.completed']
        assert len(requests) == 1
        assert requests[0].method == 'GET'
        assert requests[0].url.path == '/v1/responses/resp-1'
        assert requests[0].url.params['stream'] == 'true'
    asyncio.run(run())
