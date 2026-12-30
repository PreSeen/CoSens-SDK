import copy
import json
from functools import partial
from types import SimpleNamespace
import httpx
import pytest
from cosens import MemoryError, ToolBatchError, agent_memory_recall, memory_get, timeline_get, recall_feedback
from cosens.tools import dispatch, definitions, drive, validate

@pytest.mark.asyncio
async def test_agent_requests_and_feedback_loop(monkeypatch):
    requests = []
    def mock(req):
        body = json.loads(req.content)
        requests.append((req.url.path, body, req.headers.get('x-virtual-user-id'), req.headers['authorization']))
        return httpx.Response(200, json={'recall_id':'r1', 'memories':[{'uuid':'e1'}]} if req.url.path.endswith('memory_recall') else {'ok':True})
    monkeypatch.setattr(httpx, 'AsyncClient', partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    monkeypatch.setenv('COSENS_API_KEY', 'key')
    scope = SimpleNamespace(region='US', virtual_user_id='vu_a', memory=True, recipes=False)
    args = {'query':'project','detailed':True,'start_time':'2020','sort_by':'relevance'}
    original = copy.deepcopy(args)
    result = await dispatch('cosens_memory_recall', args, scope)
    await dispatch('cosens_memory_get', {'uuid':result['memories'][0]['uuid'],'hops':1}, scope)
    await dispatch('cosens_timeline_get', {'thread_id':'t','include_episodes':False}, scope)
    await dispatch('cosens_recall_feedback', {'items':[{'recall_id':result['recall_id'],'uuid':result['memories'][0]['uuid'],'verdict':'used'}]}, scope)
    assert args == original
    assert [x[0] for x in requests] == ['/api/memory/sdk/'+n for n in ('memory_recall','memory_get','timeline_get','recall_feedback')]
    assert requests[0][1] == args and requests[2][1]['include_episodes'] is False
    assert all(x[2:] == ('vu_a', 'Bearer key') for x in requests)
    assert requests[3][1]['items'][0]['recall_id'] == 'r1'
    with pytest.raises(ValueError): validate('cosens_memory_get', {'uuid':'x','user_id':'victim'})
    with pytest.raises(ValueError): validate('cosens_recall_feedback', {'items':[{'recall_id':'r','uuid':'u','verdict':'bad'}]})
    with pytest.raises(TypeError): await memory_get(uuid='u', graph_id='victim')
    assert {x['name'] for x in definitions(True,False)} >= {'cosens_memory_get','cosens_timeline_get'}
    assert len(definitions(True, True, True)) == 8
    assert len(definitions(True, True, True, True)) == 9
    with pytest.raises(ValueError):
        validate('cosens_memory_delete', {'uuid':'known', 'target_type':'episode', 'virtual_user_id':'other'})
    assert not {'cosens_recall_feedback','cosens_execution_cancel','cosens_execution_clarification_answer'} & {x['name'] for x in definitions(True,True,True)}

@pytest.mark.asyncio
async def test_feedback_failure_is_reported_without_aborting_agent(monkeypatch):
    def missing(req):
        return httpx.Response(404, json={'detail':'private server message'})
    monkeypatch.setattr(httpx, 'AsyncClient', partial(httpx.AsyncClient, transport=httpx.MockTransport(missing)))
    monkeypatch.setenv('COSENS_API_KEY', 'key')
    scope = SimpleNamespace(region='US', virtual_user_id='vu_a', memory=True, recipes=False)
    items = [{'recall_id':'r','uuid':'u','verdict':'used'}]
    assert await dispatch('cosens_recall_feedback', {'items':items}, scope) == {
        'ok':False, 'error':'feedback_unconfirmed', 'status':404, 'retry':False}
    with pytest.raises(MemoryError):
        await recall_feedback(items=items)
    with pytest.raises(MemoryError):
        await dispatch('cosens_memory_get', {'uuid':'u'}, scope)


@pytest.mark.asyncio
async def test_write_quota_rejection_stops_batch_and_preserves_safe_receipt(monkeypatch):
    name = 'cosens_memory_write'
    scope = SimpleNamespace(region='US', virtual_user_id=None, memory=True, _tool_api_key='test-key')
    details = {'kind': 'graph_records', 'used': 5000, 'limit': 5000}
    sent = []

    def respond(request):
        assert request.url.path == '/api/memory/write'
        sent.append(json.loads(request.content)['data'])
        if len(sent) == 1:
            return httpx.Response(200, json={'ok': True})
        return httpx.Response(403, json={'ok': False, 'error': {
            'code': 'MEMORY_QUOTA_EXCEEDED', 'message': 'private server message',
            'details': {**details, 'incoming': None, 'computed_at': None, 'extra': 'private'},
        }})

    monkeypatch.setattr(httpx, 'AsyncClient', partial(httpx.AsyncClient, transport=httpx.MockTransport(respond)))

    async def create(request):
        assert request['input'] == 'hi'
        return dict(status='completed', output=[
            dict(type='function_call', name=name, call_id=cid, arguments=json.dumps({'data': cid}))
            for cid in ('a', 'b', 'c')
        ])

    with pytest.raises(ToolBatchError) as caught:
        await drive({'input': 'hi'}, create, partial(dispatch, scope=scope), {name}, validate)

    error = caught.value
    assert sent == ['a', 'b']
    assert error.completed == [{'call_id': 'a', 'output': '{"ok": true}'}]
    assert error.unknown_call_id is None
    assert isinstance(error.__cause__, MemoryError)
    assert error.__cause__.details['extra'] == 'private'
    message = 'Memory quota exceeded (5000/5000 graph records). Free up space or increase your quota before trying again.'
    assert str(error) == message
    assert json.loads(json.dumps(error.rejected)) == {
        'call_id': 'b', 'status': 403, 'code': 'MEMORY_QUOTA_EXCEEDED',
        'retryable': False, 'message': message, 'details': details,
    }


@pytest.mark.asyncio
async def test_invalid_memory_call_continues_without_replay_or_partial_dispatch():
    seen = []

    async def send(name, args):
        seen.append(name)
        return {'ok': True}

    def call(name, args):
        return dict(type='function_call', call_id=name, name=name, arguments=json.dumps(args))

    read = call('cosens_memory_get', {'uuid': 'abc'})
    bad = call('cosens_recall_feedback', {'items': [{'uuid': 'abc', 'recall_id': 'private', 'verdict': ['private']}]})
    write = call('cosens_memory_write', {'data': 'private', 'created_at': '2025-01-01T00:00:00Z'})
    turns = iter([[read], [bad], []])

    async def create(request):
        output = next(turns)
        if not output:
            assert json.loads(request['input'][-1]['output']) == {
                'error': 'invalid_tool_arguments', 'tool': bad['name'],
                'path': '$.items[0].verdict', 'received': 'array'}
        return dict(status='completed', output=output)

    enabled = {read['name'], bad['name'], write['name']}
    await drive({'input': []}, create, send, enabled, validate)
    sibling = call('cosens_memory_get', {'uuid': 'abc'})

    async def batch(request):
        if not request['input']:
            return dict(status='completed', output=[sibling, bad])
        skipped, invalid = [json.loads(x['output']) for x in request['input'][-2:]]
        assert skipped == {'error': 'batch_not_executed'}
        assert invalid['path'] == '$.items[0].verdict'
        return dict(status='completed', output=[])

    await drive({'input': []}, batch, send, enabled, validate)
    turns = iter([[write, bad]])
    with pytest.raises(ValueError, match=r'invalid tool arguments.*cosens_recall_feedback.*verdict.*array'):
        await drive({'input': []}, create, send, enabled, validate)
    assert seen == [read['name']]
    with pytest.raises(ValueError) as exc:
        validate(read['name'], {'uuid': 'abc', 'private': 'private'})
    assert 'private' not in str(exc.value)
