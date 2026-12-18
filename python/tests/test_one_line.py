"""Scripted model and service integration: not an evaluation of model decisions."""
import json
from pathlib import Path

import httpx
import openai
import pytest
from cosens import cosens

CASE = json.loads((Path(__file__).parents[2] / 'tests/one-line.json').read_text())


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
    submissions = []
    monkeypatch.setattr(CloudRSIClient, 'execution_create', lambda *a, **kw: submissions.append(kw) or {'id':'e'})
    native = openai.OpenAI(api_key='model')
    client = cosens(native, region='US', memory=False, recipes=False, before_learn=lambda _: True)
    with pytest.raises(ValueError, match='^learning requires identity, response ID and tool call ID$'):
        await client.cosens.handle_tool_call({'response_id':'response-1', 'call_id':'call-1', 'name':'cosens_execution_create', 'arguments':json.dumps(CASE['evidence'])})
    assert submissions == []
    native.close()
