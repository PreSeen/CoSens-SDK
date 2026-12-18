"""Scripted model and service integration: not an evaluation of model decisions."""
import json
import asyncio
import hashlib
from pathlib import Path

import httpx
import openai
import pytest
from cosens import cosens

CASE = json.loads((Path(__file__).parents[2] / 'tests/one-line.json').read_text())


def assert_status_guidance(body, chat=False):
    descriptions = {item['name']: item['description'] for tool in body['tools'] for item in [tool['function'] if chat else tool]}
    for name in ('cosens_execution_create', 'cosens_execution_get'):
        for phrase in ('Report the exact status', 'queued means only accepted', 'running means learning is still in progress', 'For queued or running, do not claim learning is completed or published', 'promise automatic adoption', 'Do not promise proactive notification or automatic tracking', 'completed does not mean published', 'Future use depends on the Agent', 'Query the execution when needed for the current task or when asked'):
            assert phrase in descriptions[name]


def test_two_sessions_with_scripted_model(monkeypatch):
    monkeypatch.setenv('COSENS_API_KEY', 'cosens-test-key')
    requests, submissions, reads, model_requests = [], [], [], []
    published = False
    responses = []

    def service(req):
        requests.append((req.method, req.url.path))
        if req.url.path.endswith('/user/get'):
            return httpx.Response(200, json={'profile': 'amounts in units'})
        if req.url.path.endswith('/recall'):
            return httpx.Response(200, json={'items': []})
        if req.url.path.endswith('/recipes'):
            return httpx.Response(200, json=([{'recipe_id': CASE['recipe']['id'], 'name': 'Weekly sales', 'description': 'Sales and refunds', 'active_version_id': CASE['recipe']['version']}] if published else []))
        if '/recipes/' in req.url.path:
            reads.append(req.url.path)
            recipe = CASE['recipe']
            return httpx.Response(200, json={'id': recipe['id'], 'active_version_id': recipe['version'], 'selected_version': {'id': recipe['version'], 'content': {'name': 'Weekly sales', 'description': 'Sales and refunds', 'instructions': recipe['method']}}})
        if req.url.path.endswith('/executions') and req.method == 'POST':
            submissions.append(json.loads(req.content))
            return httpx.Response(200, json={'id': 'e1', 'status': 'queued'})
        raise AssertionError((req.method, str(req.url)))

    def model(req):
        body = json.loads(req.content)
        model_requests.append(body)
        response = responses.pop(0)
        if response == 'read':
            assert CASE['recipe']['id'] in json.dumps(body)
            assert CASE['first'] not in json.dumps(body) and CASE['correction'] not in json.dumps(body)
            output = [{'type': 'function_call', 'id': 'f-read', 'call_id': 'read', 'name': 'cosens_recipe_get', 'arguments': json.dumps({'recipe_id': CASE['recipe']['id']})}]
        elif response == 'learn':
            visible = body['input'][:5]
            assert visible == history + [{'role': 'user', 'content': CASE['approval']}]
            evidence = {'task_summary': visible[0]['content'], 'input_text': visible[0]['content'],
                        'artifact': visible[3]['content'], 'feedback': visible[2]['content']}
            output = [{'type': 'function_call', 'id': 'f-learn', 'call_id': 'learn', 'name': 'cosens_execution_create', 'arguments': json.dumps(evidence)}]
        else:
            if response == 'calculation':
                assert CASE['recipe']['method'] in json.dumps(body)
                response = str(150 - 30)
            output = [{'id': 'msg', 'type': 'message', 'role': 'assistant', 'status': 'completed', 'content': [{'type': 'output_text', 'text': response, 'annotations': []}]}]
        return httpx.Response(200, json={'id': 'response-' + str(len(model_requests)), 'object': 'response', 'created_at': 1, 'model': 'm', 'status': 'completed', 'output': output})

    native = openai.OpenAI(api_key='model-key', http_client=httpx.Client(transport=httpx.MockTransport(model)))
    orig_async, orig_sync = httpx.AsyncClient, httpx.Client
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: orig_async(transport=httpx.MockTransport(service), **kw))
    monkeypatch.setattr(httpx, 'Client', lambda **kw: orig_sync(**{**kw, 'transport': httpx.MockTransport(service)}))
    client = cosens(native, region='US', before_learn=lambda _: True)
    try:
        history = [{'role': 'user', 'content': CASE['first']}]
        responses.append('Gross sales 100')
        first = client.responses.create(model='m', input=history)
        history += [{'role': 'assistant', 'content': first.output_text}, {'role': 'user', 'content': CASE['correction']}]
        responses.append('Net sales 80. Learn this method?')
        corrected = client.responses.create(model='m', input=history)
        history.append({'role': 'assistant', 'content': corrected.output_text})
        for prompt in (CASE['accept_delivery'], CASE['decline']):
            responses.append('ok')
            client.responses.create(model='m', input=history + [{'role': 'user', 'content': prompt}])
        assert submissions == []
        responses.extend(['learn', 'queued'])
        client.responses.create(model='m', input=history + [{'role': 'user', 'content': CASE['approval']}])
        assert_status_guidance(model_requests[-1])
        assert len(submissions) == 1
        submitted = submissions[0]
        assert submitted['context']['content'] == CASE['first']
        assert len(submitted['files']) == 3
        files = {f['role']: f['content'] for f in submitted['files']}
        assert files == {'input': CASE['first'], 'artifact': corrected.output_text, 'feedback': CASE['correction']}
        # Acceptance only queues the execution. Publication is explicitly simulated.
        published = True
        second = cosens(native, region='US', before_learn=lambda _: True)
        responses.extend(['read', 'calculation'])
        result = second.responses.create(model='m', input=CASE['next'])
        assert result.output_text == str(CASE['expected_net'])
        assert len(reads) == 1 and reads[0].endswith('/sales-weekly')
        assert not any('/memory/' in path and method not in ('GET',) and not path.endswith(('/user/get', '/recall')) for method, path in requests)
        before = len(reads)
        responses.append('poem')
        second.responses.create(model='m', input=CASE['unrelated'])
        assert len(reads) == before
        assert CASE['first'] not in json.dumps(model_requests[-1])
        assert CASE['correction'] not in json.dumps(model_requests[-1])
    finally:
        native.close()


def test_denied_scripted_learning_does_not_submit(monkeypatch):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    calls = []
    from cosens.rsi.cloud import CloudRSIClient
    monkeypatch.setattr(CloudRSIClient, 'execution_create', lambda *a, **kw: calls.append(kw))
    def model(req):
        return httpx.Response(200, json={'id':'r', 'object':'response', 'created_at':1, 'model':'m', 'status':'completed', 'output':[{'id':'f', 'type':'function_call', 'call_id':'c', 'name':'cosens_execution_create', 'arguments':json.dumps(CASE['evidence'])}]})
    native = openai.OpenAI(api_key='m', http_client=httpx.Client(transport=httpx.MockTransport(model)))
    client = cosens(native, region='CN', memory=False, recipes=False, before_learn=lambda _: False)
    from cosens.tools import ToolBatchError
    with pytest.raises(ToolBatchError) as error:
        client.responses.create(model='m', input=CASE['approval'])
    assert isinstance(error.value.__cause__, PermissionError)
    assert calls == []
    native.close()

@pytest.mark.parametrize('status', ['incomplete', 'cancelled'])
def test_noncompleted_model_call_does_not_submit(monkeypatch, status):
    monkeypatch.setenv('COSENS_API_KEY', 'key')
    submissions = []
    from cosens.rsi.cloud import CloudRSIClient
    monkeypatch.setattr(CloudRSIClient, 'execution_create', lambda *a, **kw: submissions.append(kw))
    def model(req):
        return httpx.Response(200, json={'id':'r', 'object':'response', 'created_at':1, 'model':'m', 'status':status, 'output':[{'id':'f', 'type':'function_call', 'call_id':'c', 'name':'cosens_execution_create', 'arguments':json.dumps(CASE['evidence'])}]})
    native = openai.OpenAI(api_key='m', http_client=httpx.Client(transport=httpx.MockTransport(model)))
    client = cosens(native, region='US', memory=False, recipes=False)
    client.responses.create(model='m', input=CASE['approval'])
    assert submissions == []
    native.close()

@pytest.mark.asyncio
async def test_mixed_handoff_learning_preserves_ids(monkeypatch):
    monkeypatch.setenv('COSENS_API_KEY', 'key')
    from cosens.rsi.cloud import CloudRSIClient
    submissions, destinations, approvals = [], [], []
    def submit(self, **kw):
        destinations.append((str(self._http.base_url), self._http.headers['Authorization'], self._http.headers['X-Virtual-User-Id']))
        submissions.append(kw)
        return {'id':'e'}
    monkeypatch.setattr(CloudRSIClient, 'execution_create', submit)
    def model(req):
        return httpx.Response(200, json={'id':'response-1', 'object':'response', 'created_at':1, 'model':'m', 'status':'completed', 'output':[
            {'type':'function_call', 'id':'item-1', 'call_id':'call-1', 'name':'cosens_execution_create', 'arguments':json.dumps(CASE['evidence'])},
            {'type':'function_call', 'id':'item-2', 'call_id':'call-2', 'name':'host_tool', 'arguments':'{}'}]})
    native = openai.OpenAI(api_key='model', http_client=httpx.Client(transport=httpx.MockTransport(model)))
    client = cosens(native, region='US', virtual_user_id='vu', memory=False, recipes=False, before_learn=lambda _: approvals.append(True) or True)
    response = client.responses.create(model='m', input='learn')
    assert response.output[0] is response.output[0]
    monkeypatch.setenv('COSENS_API_KEY', 'changed')
    tampered = response.output[0].model_copy(update={'arguments':'{}'})
    with pytest.raises(ValueError, match='does not match'):
        await client.cosens.handle_tool_call(response.id, tampered)
    with pytest.raises(ValueError, match='unknown or expired'):
        await client.cosens.handle_tool_call('another-response', response.output[0])
    receipts = await asyncio.gather(*(client.cosens.handle_tool_call(response.id, response.output[0]) for _ in range(2)))
    assert receipts == [{'id':'e'}, {'id':'e'}]
    assert await client.cosens.handle_tool_call(response.id, response.output[0]) == {'id':'e'}
    assert len(submissions) == 1 and len(approvals) == 1
    assert destinations[0][1:] == ('Bearer key', 'vu')
    from cosens.rsi.cloud import _region_gateway
    assert destinations[0][0].startswith(_region_gateway('US'))
    identity = hashlib.sha256(b'US\0vu\0key').hexdigest()
    expected = hashlib.sha256(json.dumps([identity,'response-1','call-1'],separators=(',',':')).encode()).hexdigest()
    assert submissions[0]['idempotency_key'] == expected
    denied = cosens(native, region='US', memory=False, recipes=False, before_learn=lambda _: False)
    denied_response = denied.responses.create(model='m', input='learn')
    with pytest.raises(PermissionError, match='denied by host'):
        await denied.cosens.handle_tool_call(denied_response.id, denied_response.output[0])
    assert len(submissions) == 1
    native.close()


@pytest.mark.asyncio
async def test_chat_mixed_handoff_and_unknown_outcome(monkeypatch):
    monkeypatch.setenv('COSENS_API_KEY', 'key')
    from cosens.rsi.cloud import CloudRSIClient
    attempts = []
    def submit(*a, **kw):
        attempts.append(kw)
        raise TimeoutError('unknown result')
    monkeypatch.setattr(CloudRSIClient, 'execution_create', submit)
    def model(req):
        assert_status_guidance(json.loads(req.content), chat=True)
        return httpx.Response(200, json={'id':'chat-response', 'object':'chat.completion', 'created':1, 'model':'m', 'choices':[{'index':0,'finish_reason':'tool_calls','message':{'role':'assistant','content':None,'tool_calls':[
            {'id':'chat-call','type':'function','function':{'name':'cosens_execution_create','arguments':json.dumps(CASE['evidence'])}},
            {'id':'host','type':'function','function':{'name':'host_tool','arguments':'{}'}}]}}]})
    native = openai.OpenAI(api_key='model', http_client=httpx.Client(transport=httpx.MockTransport(model)))
    client = cosens(native, region='CN', memory=False, recipes=False, before_learn=lambda _: True)
    response = client.chat.completions.create(model='m', messages=[{'role':'user','content':'learn'}])
    for _ in range(2):
        with pytest.raises(TimeoutError, match='unknown result'):
            await client.cosens.handle_tool_call(response.id, response.choices[0].message.tool_calls[0])
    assert len(attempts) == 1
    native.close()


@pytest.mark.asyncio
@pytest.mark.parametrize('async_native', [False, True])
async def test_handoff_after_recipe_read_retains_receipts_and_baseline(monkeypatch, async_native):
    monkeypatch.setenv('COSENS_API_KEY', 'key')
    from cosens.tools import ToolHandoff
    from cosens.rsi.cloud import CloudRSIClient
    submissions, model_count = [], 0
    recipe = CASE['recipe']
    monkeypatch.setattr(CloudRSIClient, 'execution_create', lambda *a, **kw: submissions.append(kw) or {'id':'e'})
    def model(req):
        nonlocal model_count
        model_count += 1
        output = ([{'type':'function_call','id':'read-item','call_id':'read','name':'cosens_recipe_get','arguments':json.dumps({'recipe_id':recipe['id']})}]
            if model_count == 1 else [
                {'type':'function_call','id':'learn-item','call_id':'learn','name':'cosens_execution_create','arguments':json.dumps({**CASE['evidence'],'recipe_id':recipe['id']})},
                {'type':'function_call','id':'host-item','call_id':'host','name':'host_tool','arguments':'{}'}])
        return httpx.Response(200, json={'id':f'response-{model_count}','object':'response','created_at':1,'model':'m','status':'completed','output':output})
    def service(req):
        if req.url.path.endswith('/recipes'):
            return httpx.Response(200, json=[])
        if '/recipes/' in req.url.path:
            return httpx.Response(200, json={'id':recipe['id'],'active_version_id':recipe['version'],'selected_version':{'id':recipe['version'],'content':{'name':'Weekly','description':'Sales','instructions':recipe['method']}}})
        raise AssertionError(str(req.url))
    original_async = httpx.AsyncClient
    native = (openai.AsyncOpenAI(api_key='model', http_client=original_async(transport=httpx.MockTransport(model))) if async_native else
              openai.OpenAI(api_key='model', http_client=httpx.Client(transport=httpx.MockTransport(model))))
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: original_async(transport=httpx.MockTransport(service), **kw))
    client = cosens(native, region='US', memory=False, before_learn=lambda _: True)
    with pytest.raises(ToolHandoff) as caught:
        result = client.responses.create(model='m', input='learn')
        if async_native:
            await result
    handoff = caught.value
    assert handoff.completed[0]['call_id'] == 'read'
    assert handoff.request['input'][-1]['call_id'] == 'read'
    receipt = await client.cosens.handle_tool_call(handoff.response.id, handoff.response.output[0])
    assert receipt == {'id':'e'} and len(submissions) == 1
    assert submissions[0]['recipe_reference']['recipe_id'] == recipe['id']
    independent = client.responses.create(model='m', input='another chain')
    if async_native:
        independent = await independent
    with pytest.raises(ValueError, match='recipe must be read'):
        await client.cosens.handle_tool_call(independent.id, independent.output[0])
    assert len(submissions) == 1
    if async_native:
        await native.close()
    else:
        native.close()


@pytest.mark.asyncio
async def test_concurrent_chains_with_same_response_id_are_ambiguous(monkeypatch):
    monkeypatch.setenv('COSENS_API_KEY', 'key')
    from cosens.rsi.cloud import CloudRSIClient
    submissions = []
    monkeypatch.setattr(CloudRSIClient, 'execution_create', lambda *a, **kw: submissions.append(kw))
    def model(req):
        return httpx.Response(200, json={'id':'same','object':'response','created_at':1,'model':'m','status':'completed','output':[
            {'type':'function_call','id':'item','call_id':'same-call','name':'cosens_execution_create','arguments':json.dumps(CASE['evidence'])},
            {'type':'function_call','id':'host-item','call_id':'host','name':'host_tool','arguments':'{}'}]})
    native = openai.AsyncOpenAI(api_key='model', http_client=httpx.AsyncClient(transport=httpx.MockTransport(model)))
    client = cosens(native, region='US', memory=False, recipes=False)
    a,b = await asyncio.gather(client.responses.create(model='m',input='a'), client.responses.create(model='m',input='b'))
    for response in (a,b):
        with pytest.raises(ValueError, match='unknown or expired'):
            await client.cosens.handle_tool_call(response.id,response.output[0])
    assert submissions == []
    await native.close()


@pytest.mark.asyncio
async def test_handoff_capacity_expiry_and_inflight(monkeypatch):
    from types import SimpleNamespace as NS
    from cosens.wrapper import _HandoffStore
    import cosens.wrapper as wrapper
    store = _HandoffStore()
    now = [0.0]
    store.clock = lambda: now[0]
    started, release = asyncio.Event(), asyncio.Event()
    async def dispatch(*_):
        started.set()
        await release.wait()
        return {'id':'e'}
    monkeypatch.setattr(wrapper, 'dispatch', dispatch)
    scope = NS(before_learn=lambda _: True, _recipe_store=NS(generation=lambda: 0))
    call = NS(type='function_call', call_id='c', name='cosens_execution_create', arguments=json.dumps(CASE['evidence']))
    def remember(identifier):
        return store.remember(NS(id=identifier,status='completed',output=[call]),scope,'key',{'cosens_execution_create'},False)
    assert remember('first')
    pending = asyncio.create_task(store.handle('first', call))
    await started.wait()
    for i in range(511): assert remember(str(i))
    assert remember('overflow') is False
    assert remember('first')
    with pytest.raises(ValueError, match='unknown or expired'):
        await store.handle('first',call)
    now[0] = 301
    assert remember('new')
    assert remember('first')
    with pytest.raises(ValueError, match='unknown or expired'):
        await store.handle('first',call)
    release.set()
    assert await pending == {'id':'e'}
    assert remember('first')
    assert not store.entries['first'][3]


@pytest.mark.asyncio
@pytest.mark.parametrize('invalid', ['incomplete', 'empty', 'duplicate', 'missing-key'])
async def test_ineligible_response_invalidates_existing_handoff_across_keys(monkeypatch, invalid):
    monkeypatch.setenv('COSENS_API_KEY', 'first-key')
    from cosens.rsi.cloud import CloudRSIClient
    submissions, count = [], 0
    monkeypatch.setattr(CloudRSIClient, 'execution_create', lambda *a, **kw: submissions.append(kw))
    def model(req):
        nonlocal count
        count += 1
        call = {'type':'function_call','id':'item','call_id':'call','name':'cosens_execution_create','arguments':json.dumps(CASE['evidence'])}
        host = {'type':'function_call','id':'host-item','call_id':'host','name':'host_tool','arguments':'{}'}
        output = [call,host] if count == 1 else ([] if invalid == 'empty' else [call,call] if invalid == 'duplicate' else [call,host])
        status = 'incomplete' if count == 2 and invalid == 'incomplete' else 'completed'
        return httpx.Response(200,json={'id':'same','object':'response','created_at':1,'model':'m','status':status,'output':output})
    native = openai.OpenAI(api_key='model',http_client=httpx.Client(transport=httpx.MockTransport(model)))
    client = cosens(native,region='US',memory=False,recipes=False,before_learn=lambda _: True)
    first = client.responses.create(model='m',input='first')
    assert first.output[0] is first.output[0]
    if invalid == 'missing-key':
        monkeypatch.delenv('COSENS_API_KEY')
    else:
        monkeypatch.setenv('COSENS_API_KEY','second-key')
    if invalid == 'duplicate':
        with pytest.raises(ValueError, match='invalid or duplicate'):
            client.responses.create(model='m',input='second')
    else:
        client.responses.create(model='m',input='second')
    with pytest.raises(ValueError,match='unknown or expired'):
        await client.cosens.handle_tool_call(first.id,first.output[0])
    assert submissions == []
    native.close()


@pytest.mark.asyncio
async def test_retry_cancelled_read_handoff(monkeypatch):
    from types import SimpleNamespace as NS
    import cosens.wrapper as wrapper
    store = wrapper._HandoffStore()
    call = NS(type='function_call', call_id='c', name='cosens_memory_recall', arguments='{"query":"x"}')
    scope = NS(_recipe_store=NS(generation=lambda: 0))
    assert store.remember(NS(id='resp',status='completed',output=[call]),scope,'key',{call.name},False)
    attempts = []
    async def dispatch(*_):
        attempts.append(1)
        if len(attempts)==1:
            raise asyncio.CancelledError()
        return 'ok'
    monkeypatch.setattr(wrapper,'dispatch',dispatch)
    with pytest.raises(asyncio.CancelledError):
        await store.handle('resp',call)
    assert await store.handle('resp',call) == 'ok'


def test_memory_delete_returns_to_host_even_with_learning_approval(monkeypatch):
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def empty(**kwargs):
        return {}
    monkeypatch.setattr('cosens.wrapper.memory_recall', empty)
    monkeypatch.setattr('cosens.wrapper.user_get', empty)
    calls = []
    async def delete(**kwargs):
        calls.append(kwargs)
    monkeypatch.setattr('cosens.memory.memory_delete', delete)
    def model(req):
        call = dict(type='function_call', id='item', call_id='call', name='cosens_memory_delete',
                    arguments=json.dumps(dict(uuid='id', target_type='episode')))
        return httpx.Response(200, json=dict(id='resp', object='response', created_at=1,
                                             model='m', status='completed', output=[call]))
    with openai.OpenAI(api_key='model', http_client=httpx.Client(transport=httpx.MockTransport(model))) as native:
        client = cosens(native, region='US', recipes=False, before_learn=lambda _: True)
        response = client.responses.create(model='m', input='show my notes')
        assert response.output[0].name == 'cosens_memory_delete'
        assert calls == []
