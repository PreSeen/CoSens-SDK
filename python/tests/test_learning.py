import pytest
from cosens.learning import submit

@pytest.mark.asyncio
async def test_denial_does_not_submit():
    class Client:
        def execution_create(self, **kwargs):
            raise AssertionError('must not submit')
    with pytest.raises(PermissionError):
        await submit({'task_summary':'task', 'input_text':'input', 'artifact':'delivery'}, 'scope', 'response', 'call', Client(), lambda _: False)

@pytest.mark.asyncio
async def test_retry_key_and_cleanup():
    from pathlib import Path
    calls = []
    class Client:
        def execution_create(self, **kwargs):
            evidence = kwargs['evidence']
            assert Path(evidence['context_path']).read_text() == 'task'
            assert Path(evidence['files'][0]['path']).read_text() == 'delivery'
            calls.append(kwargs)
            return {'id':'e1'}
    evidence = {'task_summary':'task', 'input_text':'input', 'artifact':'delivery'}
    await submit(evidence, 'scope', 'response', 'call', Client(), lambda _: True)
    await submit(evidence, 'scope', 'response', 'call', Client(), lambda _: True)
    assert calls[0]['idempotency_key'] == calls[1]['idempotency_key']
    assert not Path(calls[0]['evidence']['context_path']).exists()

@pytest.mark.asyncio
async def test_invalid_path_rejected():
    with pytest.raises(ValueError):
        await submit({'task_summary':'task', 'input_text':'input', 'artifact':'delivery', 'path':'/etc/passwd'}, 'scope', 'response', 'call', None)

def test_learning_only_runs_cloud_create_and_returns_receipt(monkeypatch):
    from types import SimpleNamespace as NS
    from cosens.wrapper import cosens
    from cosens.rsi.cloud import CloudRSIClient
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    submissions = []
    def create_execution(self, **kwargs):
        from pathlib import Path
        submissions.append((kwargs['idempotency_key'], Path(kwargs['evidence']['context_path']).read_text(), kwargs['evidence']['input_text']))
        return {'id': 'execution-1', 'status': 'queued'}
    monkeypatch.setattr(CloudRSIClient, 'execution_create', create_execution)
    calls = []
    def create(**req):
        calls.append(req)
        if len(calls) == 1:
            return NS(id='resp-1', status='completed', output=[NS(type='function_call', call_id='call-1', name='cosens_execution_create', arguments='{"task_summary":"task","input_text":"input","artifact":"delivery"}')])
        return NS(id='resp-2', status='completed', output=[])
    client = cosens(NS(responses=NS(create=create)), region='US', memory=False, recipes=False, before_learn=lambda _: True)
    client.responses.create(input='learn')
    assert len(calls) == 2 and submissions[0][1:] == ('task','input')
    assert any(x['name'] == 'cosens_execution_create' for x in calls[0]['tools'])
    assert 'execution-1' in calls[1]['input'][-1]['output']

@pytest.mark.asyncio
async def test_forged_recipe_rejected():
    with pytest.raises(ValueError, match='recipe must be read'):
        await submit({'task_summary':'task', 'input_text':'input', 'artifact':'delivery', 'recipe_id':'fake'}, 'scope', 'response', 'call', None)

@pytest.mark.asyncio
async def test_cancel_and_clarification_forward_exactly(monkeypatch):
    from types import SimpleNamespace as NS
    from cosens.tools import dispatch
    from cosens.rsi.cloud import CloudRSIClient
    calls = []
    monkeypatch.setattr(CloudRSIClient, 'execution_cancel', lambda self, execution_id: calls.append(('cancel', execution_id)) or {'status':'cancelled'})
    monkeypatch.setattr(CloudRSIClient, 'execution_clarification_answer', lambda self, execution_id, **kwargs: calls.append(('answer', execution_id, kwargs)) or {'status':'queued'})
    scope = NS(region='CN', virtual_user_id=None, learning=True, _tool_api_key='key')
    await dispatch('cosens_execution_cancel', {'execution_id':'e'}, scope)
    await dispatch('cosens_execution_clarification_answer', {'execution_id':'e', 'question_id':'q', 'question_revision':2, 'answer':'yes'}, scope)
    assert calls == [('cancel','e'), ('answer','e',{'question_id':'q','question_revision':2,'answer':'yes'})]

@pytest.mark.parametrize('mode', ['valid', 'expired', 'identity_changed', 'revoked', 'during_approval'])
def test_recipe_read_is_retained_for_following_response(monkeypatch, mode):
    from types import SimpleNamespace as NS
    import cosens.wrapper as wrapper_module
    from cosens.wrapper import cosens
    from cosens.rsi.cloud import CloudRSIClient
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def no_context(self, args, kwargs, turn):
        return args, kwargs, None
    monkeypatch.setattr(wrapper_module.Scope, '_prepare', no_context)
    class VerifyClient:
        def __init__(self, **kwargs): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *args): pass
        async def get(self, *args, **kwargs):
            class Response:
                def raise_for_status(self): pass
                def json(self): return {'id':'r1','active_version_id':'v1','selected_version':{'id':'v1'}}
            return Response()
    import httpx
    monkeypatch.setattr(httpx, 'AsyncClient', VerifyClient)
    original_dispatch = wrapper_module.dispatch
    async def dispatch(name, args, scope):
        if name == 'cosens_recipe_get':
            scope._pending_recipe = {'id':'r1', 'version_id':'v1', 'text':'# Recipe\nFresh read' if count == 6 else '# Recipe\nDo work'}
            return {'id':'r1', 'active_version_id':'v1'}
        return await original_dispatch(name, args, scope)
    monkeypatch.setattr(wrapper_module, 'dispatch', dispatch)
    submissions = []
    def execute(self, **kwargs):
        from pathlib import Path
        submissions.append(Path(kwargs['recipe_reference']['path']).read_text())
        return {'id':'e1'}
    monkeypatch.setattr(CloudRSIClient, 'execution_create', execute)
    count = 0
    def create(**req):
        nonlocal count
        count += 1
        if count == 1:
            return NS(id='read-response', status='completed', output=[NS(type='function_call',call_id='read-call',name='cosens_recipe_get',arguments='{"recipe_id":"r1"}')])
        if count == 2:
            return NS(id='invitation', status='completed', output=[])
        if count == 3:
            return NS(id='scope-question', status='completed', output=[])
        if count == 4:
            return NS(id='scope-answer', status='completed', output=[])
        if count == 5:
            return NS(id='learn-response', status='completed', output=[NS(type='function_call',call_id='learn-call',name='cosens_execution_create',arguments='{"task_summary":"task","input_text":"input","artifact":"delivery","recipe_id":"r1"}')])
        if count == 6:
            return NS(id='reread', status='completed', output=[NS(type='function_call', call_id='read2', name='cosens_recipe_get', arguments='{"recipe_id":"r1"}')])
        if count == 7:
            return NS(id='ready2', status='completed', output=[])
        if count == 8:
            return NS(id='new-call', status='completed', output=[NS(type='function_call', call_id='learn2', name='cosens_execution_create', arguments=pending.output[0].arguments)])
        return NS(id='done', status='completed', output=[])
    client = cosens(NS(responses=NS(create=create)),region='CN',memory=False,recipes=True,before_learn=None if mode in ('revoked', 'during_approval') else lambda _: True)
    clock = [1000.0]
    client._cosens_scope._recipe_store.clock = lambda: clock[0]
    client.responses.create(input='prepare')
    clock[0] = 1200.0
    client.responses.create(previous_response_id='invitation',input='what will be sent?')
    client.responses.create(previous_response_id='scope-question',input='include my correction')
    clock[0] = 1301.0 if mode == 'expired' else 1250.0
    if mode == 'identity_changed':
        monkeypatch.setenv('COSENS_API_KEY', 'different-key')
    if mode in ('revoked', 'during_approval'):
        import asyncio
        pending = client.responses.create(previous_response_id='scope-answer',input='yes learn')
        scope = client._cosens_scope
        def revoke():
            scope._recipe_store.clear(scope._context_scope('test-key').identity)
        if mode == 'revoked':
            revoke()
        approvals = []
        def approve(_):
            approvals.append(True)
            revoke()
            return True
        with pytest.raises(PermissionError, match='read it again'):
            asyncio.run(client.cosens.handle_tool_call(pending.id, pending.output[0],
                        before_learn=approve))
        assert len(approvals) == int(mode == "during_approval") and not submissions
        client.responses.create(input='read again')
        fresh = client.responses.create(previous_response_id='ready2', input='confirm again')
        assert not submissions
        asyncio.run(client.cosens.handle_tool_call(fresh.id, fresh.output[0],
                    before_learn=lambda _: approvals.append('fresh') or True))
        assert approvals[-1] == 'fresh' and submissions == ['# Recipe\nFresh read']
        return
    if mode != 'valid':
        from cosens.tools import ToolBatchError
        with pytest.raises(ToolBatchError):
            client.responses.create(previous_response_id='scope-answer',input='yes learn')
        assert submissions == []
    else:
        client.responses.create(previous_response_id='scope-answer',input='yes learn')
        assert submissions == ['# Recipe\nDo work']

@pytest.mark.asyncio
async def test_cancel_swallowed_by_authorization_never_submits():
    import asyncio
    entered = asyncio.Event()
    class Client:
        def execution_create(self, **kwargs):
            raise AssertionError('must not submit')
    async def authorize(_):
        entered.set()
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            return True
    task = asyncio.create_task(submit({'task_summary':'task','input_text':'input','artifact':'delivery'}, 'scope','response','call', Client(), authorize))
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

@pytest.mark.asyncio
async def test_cancel_waits_for_inflight_thread_before_deleting_evidence():
    import asyncio
    import threading
    from pathlib import Path
    started, release = threading.Event(), threading.Event()
    seen = []
    class Client:
        def execution_create(self, **kwargs):
            path = Path(kwargs['evidence']['context_path'])
            seen.append(path)
            started.set()
            assert release.wait(2)
            assert path.read_text() == 'task'
            return {'id':'e1'}
    task = asyncio.create_task(submit({'task_summary':'task','input_text':'input','artifact':'delivery'}, 'scope','response','call', Client(), lambda _: True))
    assert await asyncio.to_thread(started.wait, 2)
    task.cancel()
    await asyncio.sleep(.02)
    assert not task.done()
    assert seen[0].exists()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not seen[0].exists()

@pytest.mark.asyncio
async def test_cancel_waits_for_cloud_status_operation_before_close(monkeypatch):
    import asyncio, threading
    from types import SimpleNamespace as NS
    from cosens.tools import dispatch
    from cosens.rsi.cloud import CloudRSIClient
    started, release = threading.Event(), threading.Event()
    closed = []
    def cancel(self, execution_id):
        started.set()
        assert release.wait(2)
        assert not closed
        return {'status':'cancelled'}
    monkeypatch.setattr(CloudRSIClient, 'execution_cancel', cancel)
    monkeypatch.setattr(CloudRSIClient, 'close', lambda self: closed.append(True))
    scope = NS(region='US', virtual_user_id=None, learning=True, _tool_api_key='key')
    task = asyncio.create_task(dispatch('cosens_execution_cancel', {'execution_id':'e'}, scope))
    assert await asyncio.to_thread(started.wait, 2)
    task.cancel()
    await asyncio.sleep(.02)
    assert not closed and not task.done()
    release.set()
    with pytest.raises(asyncio.CancelledError): await task
    assert closed == [True]

@pytest.mark.asyncio
async def test_cancelled_learning_reports_unknown_call_id(monkeypatch):
    import asyncio, threading
    from types import SimpleNamespace as NS
    from cosens.wrapper import cosens
    from cosens.tools import ToolCancelled
    from cosens.rsi.cloud import CloudRSIClient
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    started, release = threading.Event(), threading.Event()
    def execute(self, **kwargs):
        started.set()
        assert release.wait(2)
        return {'id':'e1'}
    monkeypatch.setattr(CloudRSIClient, 'execution_create', execute)
    async def create(**req):
        return NS(id='resp',status='completed',output=[NS(type='function_call',call_id='call-1',name='cosens_execution_create',arguments='{"task_summary":"task","input_text":"input","artifact":"delivery"}')])
    client = cosens(NS(responses=NS(create=create)), region='US', memory=False, recipes=False, before_learn=lambda _: True)
    task = asyncio.create_task(client.responses.create(input='learn'))
    assert await asyncio.to_thread(started.wait, 2)
    task.cancel()
    await asyncio.sleep(.02)
    release.set()
    with pytest.raises(asyncio.CancelledError) as caught:
        await task
    # CPython 3.10 wraps cancellation subclasses at task boundaries.
    error = caught.value if isinstance(caught.value, ToolCancelled) else caught.value.__context__
    assert isinstance(error, ToolCancelled)
    assert error.unknown_call_id == 'call-1'

@pytest.mark.asyncio
async def test_same_batch_recipe_read_and_learning_preflight_rejects_before_any_call():
    import json
    from types import SimpleNamespace as NS
    from cosens.tools import drive, validate
    response = NS(id='resp',status='completed',output=[
        NS(type='function_call',call_id='read',name='cosens_recipe_get',arguments='{"recipe_id":"r1"}'),
        NS(type='function_call',call_id='learn',name='cosens_execution_create',arguments=json.dumps({'task_summary':'task','input_text':'input','artifact':'delivery','recipe_id':'r1'})),
    ])
    called = []
    async def create(_): return response
    async def dispatch(name, args): called.append(name); return {}
    with pytest.raises(ValueError, match='same.*batch'):
        await drive({'input':'learn'},create,dispatch,{'cosens_recipe_get','cosens_execution_create'},validate)
    assert called == []

@pytest.mark.asyncio
async def test_changed_active_recipe_version_requires_reread(monkeypatch):
    from types import SimpleNamespace as NS
    from cosens.tools import dispatch
    import httpx
    version = ['v1']
    def approve(_):
        version[0] = 'v2'
        return True
    class VerifyClient:
        def __init__(self, **kwargs): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *args): pass
        async def get(self, *args, **kwargs):
            class Response:
                def raise_for_status(self): pass
                def json(self): return {'id':'r1','active_version_id':version[0],'selected_version':{'id':version[0]}}
            return Response()
    monkeypatch.setattr(httpx, 'AsyncClient', VerifyClient)
    scope = NS(region='CN',virtual_user_id=None,learning=True,_tool_api_key='key',before_learn=approve,
               _read_recipe={'id':'r1','version_id':'v1','text':'# Recipe'}, _context_scope=lambda key:NS(identity='scope'), _response_id='resp', _call_id='call', _read_recipe_expires=10, _recipe_store=NS(clock=lambda:0))
    with pytest.raises(ValueError, match='read it again'):
        await dispatch('cosens_execution_create', {'task_summary':'task','input_text':'input','artifact':'delivery','recipe_id':'r1'}, scope)

@pytest.mark.asyncio
async def test_recipe_expires_during_host_approval(monkeypatch):
    from types import SimpleNamespace as NS
    from cosens.tools import dispatch
    now = [1]
    def approve(_): now[0] = 10; return True
    scope = NS(region='CN',virtual_user_id=None,learning=True,_tool_api_key='key',before_learn=approve,
               _read_recipe={'id':'r1','version_id':'v1','text':'# Recipe'},_context_scope=lambda key:NS(identity='scope'),
               _response_id='resp',_call_id='call',_read_recipe_expires=10,_recipe_store=NS(clock=lambda:now[0]))
    with pytest.raises(ValueError, match='expired'):
        await dispatch('cosens_execution_create', {'task_summary':'task','input_text':'input','artifact':'delivery','recipe_id':'r1'}, scope)


def test_unapproved_learning_is_handed_back(monkeypatch):
    import asyncio
    import json
    from types import SimpleNamespace as NS
    from cosens import cosens
    from cosens.rsi.cloud import CloudRSIClient
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    submitted = []
    monkeypatch.setattr(CloudRSIClient, 'execution_create', lambda self, **kw: submitted.append(kw) or {'id':'exec'})
    call = NS(type='function_call', name='cosens_execution_create', id='item', call_id='learn',
              arguments=json.dumps(dict(task_summary='task', input_text='question', artifact='answer')))
    response = NS(id='resp', output=[call], status='completed')
    def create(**req):
        assert any(t['name'] == call.name for t in req['tools'])
        assert not submitted
        return response
    client = cosens(NS(responses=NS(create=create)), region='US', memory=False, recipes=False)
    assert client.responses.create(input='ok') is response
    with pytest.raises(PermissionError):
        asyncio.run(client.cosens.handle_tool_call('resp', call))
    assert not submitted
    asyncio.run(client.cosens.handle_tool_call('resp', call, before_learn=lambda e: e['artifact']=='answer'))
    assert len(submitted) == 1


def test_system_only_passthrough(monkeypatch):
    from types import SimpleNamespace as NS
    from cosens import cosens
    monkeypatch.setenv('COSENS_API_KEY', 'key')
    request = {'input':[{'role':'system','content':'system'}]}
    client = cosens(NS(responses=NS(create=lambda **kw: kw)), region='CN')
    assert client.responses.create(**request) == request
