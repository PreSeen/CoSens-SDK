import asyncio
from types import SimpleNamespace

import pytest
from cosens import cosens


class Endpoint:
    def __init__(self, result):
        self.result = result
        self.calls = []
        self.other = 'delegated'

    def create(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        return self.result


def client(result):
    endpoint = Endpoint(result)
    return SimpleNamespace(responses=endpoint, chat=SimpleNamespace(completions=endpoint), other='client'), endpoint


def test_passthrough_and_scope_isolation():
    result = iter(['stream'])
    native, endpoint = client(result)
    wrapped = cosens(native, region='US', virtual_user_id='one')
    other = cosens(native, region='CN', virtual_user_id='two')
    seen = []
    wrapped._cosens_scope.execute = lambda create, args, kwargs, turn: (seen.append(turn), create(*args, **kwargs))[1]
    payload = [{'role': 'user', 'content': 'hello'}]
    assert wrapped.responses.create(input=payload, stream=True) is result
    assert endpoint.calls == [((), {'input': payload, 'stream': True})]
    assert seen[0].text == 'hello'
    assert wrapped.other == 'client' and wrapped.responses.other == 'delegated'
    assert other._cosens_scope is not wrapped._cosens_scope
    assert other._cosens_scope.virtual_user_id == 'two'
    assert other.chat.completions.create(messages=[{'role': 'tool', 'content': 'ok'}]) is result
    assert len(seen) == 1


def test_async_passthrough():
    async def create(**kwargs):
        return kwargs
    native = SimpleNamespace(responses=SimpleNamespace(create=create))
    wrapped = cosens(native, region='US-dev', learning=False)
    assert asyncio.run(wrapped.responses.create(input='hi')) == {'input': 'hi'}


def test_region_validation_and_duplicate(monkeypatch):
    native, _ = client(None)
    monkeypatch.delenv('COSENS_REGION', raising=False)
    with pytest.raises(ValueError): cosens(native)
    with pytest.raises(ValueError): cosens(native, region='invalid')
    monkeypatch.setenv('COSENS_REGION', 'CN-dev')
    wrapped = cosens(native)
    assert wrapped._cosens_scope.region == 'CN-dev'
    with pytest.raises(ValueError): cosens(wrapped, region='CN')


def test_attribute_assignment_and_tuple_turn():
    native, endpoint = client(None)
    wrapped = cosens(native, region='CN')
    wrapped.other = 'updated'
    wrapped.responses.other = 'changed'
    assert native.other == 'updated'
    assert endpoint.other == 'changed'
    seen = []
    wrapped._cosens_scope.execute = lambda create, args, kwargs, turn: (seen.append(turn), create(*args, **kwargs))[1]
    wrapped.chat.completions.create(messages=({'role': 'user', 'content': 'tuple'},))
    assert seen[0].text == 'tuple'


def test_real_openai_raw_and_streaming_response_paths():
    import httpx
    openai = pytest.importorskip("openai")

    requests = []
    def respond(request):
        requests.append(request)
        if request.url.path.endswith('/chat/completions'):
            body = {'id': 'chat', 'object': 'chat.completion', 'created': 1, 'model': 'm', 'choices': []}
        else:
            body = {'id': 'resp', 'object': 'response', 'created_at': 1, 'model': 'm', 'output': []}
        return httpx.Response(200, json=body)

    native = openai.OpenAI(api_key='test', http_client=httpx.Client(transport=httpx.MockTransport(respond)))
    wrapped = cosens(native, region='US')
    turns = []
    wrapped._cosens_scope.execute = lambda create, args, kwargs, turn: (turns.append(turn), create(*args, **kwargs))[1]
    wrapped.api_key = 'changed'
    assert native.api_key == 'changed'
    raw = wrapped.with_raw_response.responses.create(model='m', input='raw')
    assert raw.parse().id == 'resp'
    raw_chat = wrapped.chat.completions.with_raw_response.create(model='m', messages=({'role': 'user', 'content': 'tuple'},))
    assert raw_chat.parse().id == 'chat'
    with wrapped.responses.with_streaming_response.create(model='m', input='stream') as response:
        assert response.parse().id == 'resp'
    with wrapped.with_streaming_response.chat.completions.create(model='m', messages=[{'role': 'user', 'content': 'chat stream'}]) as response:
        assert response.parse().id == 'chat'
    assert [turn.text for turn in turns] == ['raw', 'tuple', 'stream', 'chat stream']
    assert len(requests) == 4
    native.close()


def test_real_async_openai_raw_and_streaming_response_paths():
    import httpx
    openai = pytest.importorskip("openai")

    async def run():
        async def respond(request):
            return httpx.Response(200, json={'id': 'resp', 'object': 'response', 'created_at': 1, 'model': 'm', 'output': []})
        native = openai.AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(respond)))
        wrapped = cosens(native, region='CN')
        turns = []
        wrapped._cosens_scope.execute = lambda create, args, kwargs, turn: (turns.append(turn), create(*args, **kwargs))[1]
        raw = await wrapped.responses.with_raw_response.create(model='m', input='raw')
        assert raw.parse().id == 'resp'
        async with wrapped.with_streaming_response.responses.create(model='m', input='stream') as response:
            assert (await response.parse()).id == 'resp'
        assert [turn.text for turn in turns] == ['raw', 'stream']
        await native.close()

    asyncio.run(run())


def test_iterator_input_skips_enhancement_without_consuming():
    events = []
    def messages():
        events.append('consumed')
        yield {'role': 'user', 'content': 'hi'}
    native = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **kwargs: kwargs['messages'])))
    wrapped = cosens(native, region='US')
    source = messages()
    import warnings
    with warnings.catch_warnings():
        warnings.simplefilter('error')
        result = wrapped.chat.completions.create(messages=source)
    assert 'skipped enhancement' in wrapped._cosens_scope.last_diagnostic
    assert result is source and events == []
    assert next(result)['content'] == 'hi'


def test_real_openai_context_managers():
    openai = pytest.importorskip("openai")
    with cosens(openai.OpenAI(api_key='test'), region='US') as wrapped:
        assert wrapped._cosens_scope.region == 'US'
    async def run():
        async with cosens(openai.AsyncOpenAI(api_key='test'), region='CN') as wrapped:
            assert wrapped._cosens_scope.region == 'CN'
    asyncio.run(run())


def test_async_openai_iterator_is_not_consumed_until_await():
    import httpx
    openai = pytest.importorskip('openai')
    async def run():
        events = []
        async def respond(request):
            return httpx.Response(200, json={'id': 'chat', 'object': 'chat.completion', 'created': 1, 'model': 'm', 'choices': []})
        native = openai.AsyncOpenAI(api_key='test', http_client=httpx.AsyncClient(transport=httpx.MockTransport(respond)))
        wrapped = cosens(native, region='US')
        def messages():
            events.append('consumed')
            yield {'role': 'user', 'content': 'hello'}
        call = wrapped.chat.completions.create(model='m', messages=messages())
        assert 'skipped enhancement' in wrapped._cosens_scope.last_diagnostic
        assert events == []
        await call
        assert events == ['consumed']
        await native.close()
    asyncio.run(run())


def test_real_openai_stream_helpers_use_scope():
    openai = pytest.importorskip('openai')
    for factory in (openai.OpenAI, openai.AsyncOpenAI):
        native = factory(api_key='test')
        wrapped = cosens(native, region='US')
        turns = []
        sentinel = object()
        wrapped._cosens_scope.execute = lambda create, args, kwargs, turn: (turns.append(turn), sentinel)[1]
        assert wrapped.responses.stream(model='m', input='response') is sentinel
        assert wrapped.chat.completions.stream(model='m', messages=[{'role': 'user', 'content': 'chat'}]) is sentinel
        assert [turn.text for turn in turns] == ['response', 'chat']
        if factory is openai.OpenAI:
            native.close()
        else:
            asyncio.run(native.close())


def test_real_async_stream_iterators_wait_for_enter_and_exit_on_error():
    openai = pytest.importorskip('openai')
    async def run():
        native = openai.AsyncOpenAI(api_key='test')
        wrapped = cosens(native, region='US')
        events = []
        class Context:
            async def __aenter__(self):
                events.append('enter')
                return 'stream'
            async def __aexit__(self, exc_type, exc, tb):
                events.append(('exit', exc_type))
        wrapped._cosens_scope.execute = lambda create, args, kwargs, turn: (events.append(turn.text), Context())[1]
        def messages():
            events.append('consumed')
            yield {'role': 'user', 'content': 'hello'}
        for endpoint in (wrapped.chat.completions.stream, wrapped.chat.completions.with_streaming_response.create):
            events.clear()
            context = endpoint(model='m', messages=messages())
            assert 'skipped enhancement' in wrapped._cosens_scope.last_diagnostic
            assert events == []
            # Constructing the native stream context does not consume the iterator.
            assert context is not None
            import inspect
            for item in vars(context).values():
                if inspect.iscoroutine(item):
                    item.close()
        with pytest.raises(RuntimeError, match='body'):
            async with wrapped.chat.completions.stream(model='m', messages=[{'role': 'user', 'content': 'hello'}]) as stream:
                assert stream == 'stream'
                raise RuntimeError('body')
        assert events == ['hello', 'enter', ('exit', RuntimeError)]
        await native.close()
    asyncio.run(run())


def test_real_openai_missing_arguments_precede_iterator_consumption():
    openai = pytest.importorskip('openai')
    def broken():
        raise RuntimeError('must not consume')
        yield
    async def check_async():
        native = openai.AsyncOpenAI(api_key='test')
        wrapped = cosens(native, region='US')
        for get_call in (lambda c: c.chat.completions.create, lambda c: c.chat.completions.stream):
            with pytest.raises(TypeError) as expected:
                get_call(native)(messages=broken())
            with pytest.raises(TypeError) as actual:
                get_call(wrapped)(messages=broken())
            assert str(actual.value) == str(expected.value)
        with pytest.raises(TypeError) as expected:
            await native.chat.completions.with_raw_response.create(messages=broken())
        with pytest.raises(TypeError) as actual:
            await wrapped.chat.completions.with_raw_response.create(messages=broken())
        assert str(actual.value) == str(expected.value)
        await native.close()
    for factory in (openai.OpenAI,):
        native = factory(api_key='test')
        wrapped = cosens(native, region='US')
        for get_call in (lambda c: c.chat.completions.create, lambda c: c.chat.completions.stream):
            with pytest.raises(TypeError) as expected:
                get_call(native)(messages=broken())
            with pytest.raises(TypeError) as actual:
                get_call(wrapped)(messages=broken())
            assert str(actual.value) == str(expected.value)
        native.close()
    asyncio.run(check_async())


def test_real_openai_copy_keeps_scope():
    openai = pytest.importorskip('openai')
    native = openai.OpenAI(api_key='test')
    wrapped = cosens(native, region='US')
    seen = []
    wrapped._cosens_scope.execute = lambda create, args, kwargs, turn: seen.append(turn.text)
    for clone in (wrapped.copy(timeout=5), wrapped.with_options(timeout=6)):
        assert clone._cosens_scope is not wrapped._cosens_scope
        clone._cosens_scope.memory = False
        assert wrapped._cosens_scope.memory is True
        clone.responses.create(model='m', input='copy')
    assert seen == ['copy', 'copy']
    native.close()


def test_real_async_method_coroutine_introspection():
    import inspect
    openai = pytest.importorskip('openai')
    native = openai.AsyncOpenAI(api_key='test')
    wrapped = cosens(native, region='US')
    if hasattr(inspect, 'markcoroutinefunction'):
        assert inspect.iscoroutinefunction(wrapped.responses.create) == inspect.iscoroutinefunction(native.responses.create)
        assert inspect.iscoroutinefunction(wrapped.chat.completions.create) == inspect.iscoroutinefunction(native.chat.completions.create)
        assert inspect.iscoroutinefunction(wrapped.responses.with_raw_response.create) == inspect.iscoroutinefunction(native.responses.with_raw_response.create)
    asyncio.run(native.close())


def test_reiterable_input_and_diagnostic_lifecycle(monkeypatch):
    monkeypatch.delenv("COSENS_API_KEY", raising=False)
    class Reiterable:
        def __iter__(self):
            raise AssertionError('must not inspect')
    endpoint = SimpleNamespace(create=lambda **kwargs: kwargs)
    native = SimpleNamespace(responses=endpoint, copy=lambda: SimpleNamespace(responses=endpoint))
    wrapped = cosens(native, region='US')
    source = Reiterable()
    result = wrapped.responses.create(input=source)
    assert result['input'] is source
    assert 'skipped enhancement' in wrapped._cosens_scope.last_diagnostic
    clone = wrapped.copy()
    assert clone._cosens_scope.last_diagnostic is None
    nested = Reiterable()
    payload = [{'role': 'user', 'content': nested}]
    assert wrapped.responses.create(input=payload)['input'] is payload
    assert 'skipped enhancement' in wrapped._cosens_scope.last_diagnostic
    wrapped.responses.create(input='hello')
    assert 'COSENS_API_KEY' in wrapped._cosens_scope.last_diagnostic
