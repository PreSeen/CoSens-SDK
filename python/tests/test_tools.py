import copy
from types import SimpleNamespace as NS
import pytest
from cosens import MemoryError, ToolBatchError
from cosens.tools import drive, register_tools


def reply(*calls):
    return NS(status='completed', output=[NS(type='function_call', call_id=id, name=name, arguments='{}') for id, name in calls])


@pytest.mark.asyncio
async def test_pure_calls_continue_without_mutating_request():
    request = {'input': 'hello'}
    original = copy.deepcopy(request)
    seen = []
    async def create(req):
        seen.append(req)
        return reply(('a', 'cosens_recipe_get')) if len(seen) == 1 else reply()
    async def dispatch(name, args):
        return {'value': 1}
    await drive(request, create, dispatch, {'cosens_recipe_get'})
    assert len(seen) == 2
    assert seen[1]['input'][-1] == {'type': 'function_call_output', 'call_id': 'a', 'output': '{"value": 1}'}
    assert request == original


@pytest.mark.asyncio
async def test_mixed_batch_handed_back_untouched():
    response = reply(('a', 'business'), ('b', 'cosens_recipe_get'))
    async def create(req): return response
    async def dispatch(name, args): raise AssertionError('must not execute')
    assert await drive({'input': 'hello'}, create, dispatch, {'cosens_recipe_get'}) is response


@pytest.mark.asyncio
async def test_limit_and_name_collision():
    counter = iter(range(10))
    async def create(req): return reply((str(next(counter)), 'cosens_recipe_get'))
    async def dispatch(name, args): return {}
    with pytest.raises(RuntimeError) as limit:
        await drive({'input': 'hello'}, create, dispatch, {'cosens_recipe_get'})
    assert '4' in str(limit.value.__cause__)
    with pytest.raises(ValueError, match='collision'):
        register_tools({'tools': [{'type': 'function', 'name': 'cosens_recipe_get'}]}, [{'name': 'cosens_recipe_get'}], False)


def test_wrapper_executes_pure_tool_batch(monkeypatch):
    import asyncio
    from cosens.wrapper import cosens, Scope
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(name, args, scope): return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    calls = []
    def create(**kwargs):
        calls.append(kwargs)
        return NS(status='completed', output=[NS(type='function_call', call_id='id1', name='cosens_recipe_get', arguments='{"recipe_id":"r"}')]) if len(calls) == 1 else reply()
    wrapped = cosens(NS(responses=NS(create=create)), region='US')
    wrapped.responses.create(input='hello')
    assert len(calls) == 2
    assert calls[1]['input'][-1]['call_id'] == 'id1'
    assert 'cosens_recipe_get' in {item['name'] for item in calls[0]['tools']}


@pytest.mark.asyncio
async def test_write_and_delete_use_gateway_contract(monkeypatch):
    from cosens import memory as memory_module
    from cosens.tools import dispatch
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    seen = []
    async def request(method, path, body=None, **kwargs):
        seen.append((method, path, body, kwargs)); return {'ok': True}
    monkeypatch.setattr(memory_module, '_request', request)
    scope = NS(region='US', virtual_user_id='vu', memory=True, recipes=True)
    await dispatch('cosens_memory_write', {'data': 'hello'}, scope)
    await dispatch('cosens_memory_delete', {'uuid': 'id', 'target_type': 'episode'}, scope)
    assert [(x[1], x[2]) for x in seen] == [('/write', {'data': 'hello'}), ('/delete', {'uuid': 'id', 'target_type': 'episode'})]
    assert all(x[3]['virtual_user_id'] == 'vu' for x in seen)
    with pytest.raises(ValueError):
        await dispatch('cosens_memory_delete', {'uuid': 'id', 'target_type': 'bad'}, scope)


@pytest.mark.asyncio
async def test_chat_parallel_calls_keep_ids_and_mixed_batch_is_untouched():
    def chat(*names):
        return NS(choices=[NS(finish_reason='tool_calls' if names else 'stop', message=NS(role='assistant', content=None, tool_calls=[NS(id=id, type='function', function=NS(name=name, arguments='{}')) for id, name in names]))])
    seen = []
    async def create(req):
        seen.append(req)
        return chat(('a', 'cosens_recipe_get'), ('b', 'cosens_memory_recall')) if len(seen) == 1 else chat()
    async def dispatch(name, args): return {'name': name}
    await drive({'messages': [{'role':'user','content':'hi'}]}, create, dispatch, {'cosens_recipe_get', 'cosens_memory_recall'})
    assert [x['tool_call_id'] for x in seen[1]['messages'][-2:]] == ['a', 'b']


@pytest.mark.asyncio
async def test_preflight_and_duplicate_across_rounds():
    from cosens.tools import validate
    executed = []
    async def dispatch(name, args): executed.append(name); return {}
    response = NS(status='completed', output=[NS(type='function_call', call_id='1', name='cosens_memory_write', arguments='{"data":"ok"}'), NS(type='function_call', call_id='2', name='cosens_memory_delete', arguments='{"uuid":"id","target_type":"bad"}')])
    async def invalid(req): return response
    with pytest.raises(ValueError):
        await drive({'input':'hi'}, invalid, dispatch, {'cosens_memory_write','cosens_memory_delete'}, validate)
    assert executed == []
    async def repeated(req): return reply(('same', 'cosens_recipe_get'))
    with pytest.raises(RuntimeError) as repeated_error:
        await drive({'input':'hi'}, repeated, dispatch, {'cosens_recipe_get'})
    assert 'across turns' in str(repeated_error.value.__cause__)
    assert executed == ['cosens_recipe_get']


@pytest.mark.asyncio
async def test_unknown_native_call_and_forced_choice_are_handed_back():
    response = NS(status='completed', output=[NS(type='function_call', call_id='1', name='cosens_recipe_get', arguments='{}'), NS(type='custom_tool_call', call_id='2')])
    async def create(req): return response
    async def dispatch(*args): raise AssertionError('unexpected execution')
    assert await drive({'input':'hi'}, create, dispatch, {'cosens_recipe_get'}) is response
    only = reply(('1','cosens_recipe_get'))
    async def forced(req): return only
    assert await drive({'input':'hi', 'tool_choice': {'type':'function','name':'cosens_recipe_get'}}, forced, dispatch, {'cosens_recipe_get'}) is only


def test_wrapper_binds_credentials_for_tool_round(monkeypatch):
    from cosens.wrapper import cosens, Scope
    monkeypatch.setenv('COSENS_API_KEY', 'original')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    seen = []
    async def dispatch(name, args, scope): seen.append(scope._tool_api_key); return {}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    calls = []
    def create(**kwargs):
        calls.append(kwargs)
        monkeypatch.setenv('COSENS_API_KEY', 'changed')
        return NS(status='completed', output=[NS(type='function_call', call_id='id', name='cosens_recipe_get', arguments='{"recipe_id":"r"}')]) if len(calls) == 1 else reply()
    cosens(NS(responses=NS(create=create)), region='US').responses.create(input='hi')
    assert seen == ['original']


@pytest.mark.asyncio
async def test_partial_batch_failure_exposes_completed_receipts():
    async def create(req): return reply(('1', 'cosens_memory_write'), ('2', 'cosens_memory_delete'))
    async def dispatch(name, args):
        if name == 'cosens_memory_delete': raise RuntimeError('failed')
        return {'episode_id':'saved'}
    with pytest.raises(ToolBatchError) as error:
        await drive({'input':'hi'}, create, dispatch, {'cosens_memory_write','cosens_memory_delete'})
    assert error.value.completed == [{'call_id':'1','output':'{"episode_id": "saved"}'}]


@pytest.mark.asyncio
@pytest.mark.parametrize('details', [
    None, ['private'], {'kind': 'file_bytes', 'used': 1, 'limit': 1},
    {'kind': 'graph_records', 'used': True, 'limit': 1},
    {'kind': 'graph_records', 'used': 5, 'limit': -1},
    {'kind': 'graph_records', 'used': 2**53, 'limit': 5},
])
async def test_write_quota_rejection_without_valid_counts(details):
    name = 'cosens_memory_write'

    async def create(request):
        return reply(('first', name))

    async def fail(*args):
        raise MemoryError('private', status=403, code='MEMORY_QUOTA_EXCEEDED', details=details)

    with pytest.raises(ToolBatchError) as caught:
        await drive({'input': 'hi'}, create, fail, {name})
    error = caught.value
    assert error.completed == [] and error.unknown_call_id is None
    assert error.rejected == {
        'call_id': 'first', 'status': 403, 'code': 'MEMORY_QUOTA_EXCEEDED', 'retryable': False,
        'message': 'Memory quota exceeded. Free up space or increase your quota before trying again.',
    }


@pytest.mark.asyncio
@pytest.mark.parametrize('name,cause', [
    ('cosens_memory_write', MemoryError('denied', status=403, code='PERMISSION_DENIED')),
    ('cosens_memory_write', MemoryError('timeout', code='timeout')),
    ('cosens_memory_write', MemoryError('failed', status=503, code='MEMORY_QUOTA_EXCEEDED')),
    ('cosens_document_upload', MemoryError('full', status=403, code='MEMORY_QUOTA_EXCEEDED')),
    ('cosens_memory_write', RuntimeError('403 MEMORY_QUOTA_EXCEEDED')),
])
async def test_only_explicit_write_quota_rejection_clears_unknown_call(name, cause):
    async def create(request):
        return reply(('first', name))

    async def fail(*args):
        raise cause

    with pytest.raises(ToolBatchError) as caught:
        await drive({'input': 'hi'}, create, fail, {name})
    assert caught.value.unknown_call_id == 'first'
    assert caught.value.rejected is None
    assert caught.value.__cause__ is cause


@pytest.mark.asyncio
async def test_async_wrapper_executes_tool_round(monkeypatch):
    from cosens.wrapper import cosens, Scope
    monkeypatch.setenv('COSENS_API_KEY', 'test-key')
    async def prepare(self, args, kwargs, turn): return args, kwargs, None
    async def dispatch(name, args, scope): return {'ok': True}
    monkeypatch.setattr(Scope, '_prepare', prepare)
    monkeypatch.setattr('cosens.wrapper.dispatch', dispatch)
    calls = []
    async def create(**kwargs):
        calls.append(kwargs)
        return NS(status='completed', output=[NS(type='function_call', call_id='id', name='cosens_recipe_get', arguments='{"recipe_id":"r"}')]) if len(calls) == 1 else reply()
    await cosens(NS(responses=NS(create=create)), region='CN').responses.create(input='hello')
    assert len(calls) == 2 and calls[1]['input'][-1]['call_id'] == 'id'


@pytest.mark.asyncio
async def test_all_later_failures_keep_receipts_and_timeout_is_unknown():
    for mode in ('create', 'duplicate', 'limit', 'serialize'):
        count = 0
        async def create(req):
            nonlocal count
            count += 1
            if mode == 'create' and count == 2: raise RuntimeError('model failed')
            return reply((('same' if mode == 'duplicate' else str(count)), 'cosens_recipe_get'))
        async def dispatch(name, args):
            if mode == 'serialize': return object()
            return {'ok':True}
        with pytest.raises(ToolBatchError) as error:
            await drive({'input':'hi'}, create, dispatch, {'cosens_recipe_get'})
        assert error.value.completed[0]['call_id'] == ('same' if mode == 'duplicate' else '1')
        if mode == 'serialize': assert 'result' in error.value.completed[0]
        assert error.value.unknown_call_id is None
    calls = []
    async def timeout(name, args): calls.append(name); raise TimeoutError()
    async def first(req): return reply(('timeout', 'cosens_memory_write'))
    with pytest.raises(ToolBatchError) as error:
        await drive({'input':'hi'}, first, timeout, {'cosens_memory_write'})
    assert error.value.completed == [] and error.value.unknown_call_id == 'timeout'
    assert calls == ['cosens_memory_write']


@pytest.mark.asyncio
async def test_later_mixed_handoff_includes_native_response_and_history():
    from cosens.tools import ToolHandoff
    calls = []
    mixed = reply(('b', 'business'), ('c', 'cosens_recipe_get'))
    async def create(req):
        calls.append(req)
        return reply(('a', 'cosens_recipe_get')) if len(calls) == 1 else mixed
    async def dispatch(name, args): return {'ok':True}
    with pytest.raises(ToolHandoff) as error:
        await drive({'input':'hi'}, create, dispatch, {'cosens_recipe_get'})
    assert error.value.response is mixed and error.value.request['input'][-1]['call_id'] == 'a'
    assert error.value.completed[0]['call_id'] == 'a'


@pytest.mark.asyncio
async def test_incomplete_model_calls_never_execute():
    for response in (NS(status='incomplete', output=reply(('a','cosens_recipe_get')).output), NS(choices=[NS(finish_reason='length', message=NS(tool_calls=[NS(id='a',type='function',function=NS(name='cosens_recipe_get',arguments='{}'))]))])):
        async def create(req): return response
        async def dispatch(*args): raise AssertionError('unexpected execution')
        request = {'messages':[]} if hasattr(response,'choices') else {'input':'hi'}
        assert await drive(request, create, dispatch, {'cosens_recipe_get'}) is response


@pytest.mark.asyncio
async def test_cancellation_retains_outcome_without_swallowing_cancel():
    import asyncio
    from cosens import ToolCancelled
    calls = []
    async def create(req): return reply(('id','cosens_memory_write'))
    async def dispatch(name,args): calls.append(name); raise asyncio.CancelledError()
    with pytest.raises(asyncio.CancelledError) as error:
        await drive({'input':'hi'},create,dispatch,{'cosens_memory_write'})
    assert isinstance(error.value, ToolCancelled)
    assert error.value.completed == [] and error.value.unknown_call_id == 'id'
    assert calls == ['cosens_memory_write']


@pytest.mark.asyncio
async def test_incomplete_final_response_after_tool_returns_handoff():
    from cosens import ToolHandoff
    calls = []
    incomplete = NS(status='incomplete', output=[])
    async def create(req):
        calls.append(req)
        return reply(('id', 'cosens_recipe_get')) if len(calls) == 1 else incomplete
    async def dispatch(name,args): return {'ok':True}
    with pytest.raises(ToolHandoff) as error:
        await drive({'input':'hi'}, create, dispatch, {'cosens_recipe_get'})
    assert error.value.response is incomplete
    assert error.value.request['input'][-1]['call_id'] == 'id'
    assert error.value.completed[0]['call_id'] == 'id'


def test_document_tool_host_authorization(monkeypatch):
    import asyncio
    from types import SimpleNamespace
    import pytest
    import cosens.memory as memory
    from cosens.tools import definitions, dispatch, validate
    calls = []
    async def upload(**kwargs):
        calls.append(kwargs)
        return {"batch_id": "b", "authorization": "key-a", "files": [{"file_id":"file-key-a", "status":"created", "recall_ready":False, "filename":"/secret/report", "metadata":{"token":"key-a"}}], "rejected":[{"error":{"code":"code-key-a", "message":"/secret/report", "details":{"token":"key-a"}}}]}
    monkeypatch.setattr(memory, "document_upload", upload)
    scope = SimpleNamespace(region="US", virtual_user_id="vu-a", memory=True, recipes=False, learning=False, resolve_document=lambda ref: "/secret/report" if ref == "ref-1" else None, file_base_url="https://us-files.example", _tool_api_key="key-a")
    async def run():
        result = await dispatch("cosens_document_upload", {"file_ref":"ref-1"}, scope)
        assert result == {"batch_id":"b", "files":[{"file_id":"file-[redacted]", "status":"created", "recall_ready":False}], "rejected":[{"error":{"code":"code-[redacted]"}}]}
        assert "/secret/report" not in str(result) and "key-a" not in str(result)
        scope.region, scope.file_base_url, scope.virtual_user_id, scope._tool_api_key = "CN", "https://cn-files.example", "vu-b", "key-b"
        await dispatch("cosens_document_upload", {"file_ref":"ref-1"}, scope)
        with pytest.raises(ValueError, match="not authorized"):
            await dispatch("cosens_document_upload", {"file_ref":"/etc/passwd"}, scope)
        with pytest.raises(ValueError):
            validate("cosens_document_upload", {"path":"/etc/passwd"})
        async def fail(ref): raise RuntimeError("/secret and key-a")
        scope.resolve_document = fail
        with pytest.raises(ValueError, match="could not be resolved") as exc:
            await dispatch("cosens_document_upload", {"file_ref":"ref-1"}, scope)
        assert "secret" not in str(exc.value)
    asyncio.run(run())
    assert calls[0] == dict(path="/secret/report", file_base_url="https://us-files.example", virtual_user_id="vu-a", base_url="https://rsi.cosens.ai/api/memory", api_key="key-a")
    from cosens.rsi.cloud import _region_gateway
    assert calls[1] == dict(path="/secret/report", file_base_url="https://cn-files.example", virtual_user_id="vu-b", base_url=_region_gateway("CN") + "/api/memory", api_key="key-b")
    assert not any(x["name"] == "cosens_document_upload" for x in definitions(True,False))
    assert any(x["name"] == "cosens_document_upload" for x in definitions(True,False,False,True))
    assert not any(x["name"] == "cosens_document_upload" for x in definitions(False,False,False,True))


@pytest.mark.asyncio
async def test_mixed_handoff_rejects_id_already_executed():
    count = 0
    async def create(_):
        nonlocal count
        count += 1
        return reply(('same', 'cosens_recipe_get')) if count == 1 else reply(('same','cosens_recipe_get'), ('host','host_tool'))
    async def dispatch(*_): return {'ok':True}
    with pytest.raises(ToolBatchError) as caught:
        await drive({'input':'hello'}, create, dispatch, {'cosens_recipe_get'})
    assert caught.value.completed[0]['call_id'] == 'same'
    assert str(caught.value.__cause__) == 'duplicate tool call ID across turns'


@pytest.mark.asyncio
async def test_hidden_drafts_are_not_replayed_as_delivered():
    names = ['cosens_recipe_get', 'cosens_recall_feedback']
    drafts = [
        dict(role='assistant', content='Hidden report', tool_calls=[
            dict(id=name, type='function', function=dict(name=name, arguments='{}'))
        ]) for name in names
    ]
    final = NS(choices=[NS(message=dict(role='assistant', content='Final report'), finish_reason='stop')])
    seen = []

    async def create(req):
        seen.append(req)
        if len(seen) <= len(drafts):
            return NS(choices=[NS(message=drafts[len(seen)-1], finish_reason='tool_calls')])
        return final

    async def dispatch(name, args):
        return {'version': 1}

    request = {'messages': [{'role': 'user', 'content': 'Report'}]}
    assert await drive(request, create, dispatch, set(names)) is final
    history = seen[-1]['messages']
    assert history[1::2] == [dict(draft, content=None) for draft in drafts]
    assert [m['tool_call_id'] for m in history[2::2]] == names
    assert all(draft['content'] == 'Hidden report' for draft in drafts)
