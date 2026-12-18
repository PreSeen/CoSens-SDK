from types import SimpleNamespace
from cosens.reminder import CAPABILITY, REMINDER, remind
from cosens.turn_boundary import parse_turn
from cosens import cosens


def test_visible_events_and_immutable_input():
    scope = SimpleNamespace(learning=True)
    def run(items):
        req = {'input': items, 'instructions': 'native'}
        out = remind(req, parse_turn(req), scope, learning_tool_available=True)
        assert req['instructions'] == 'native'
        return out.get('instructions', '')
    user = {'role': 'user', 'content': [{'type': 'input_text', 'text': 'hello'}]}
    assistant = lambda n: {'role': 'assistant', 'content': [{'type': 'output_text', 'text': '😀' * n}], 'status': 'completed'}
    tool = lambda n: {'type': 'function_call_output', 'call_id': str(n), 'output': 'ok'}
    assert REMINDER not in run([user, assistant(1999), tool(1)])
    assert REMINDER in run([user, assistant(2000), tool(1)])
    assert REMINDER in run([user, assistant(1), user])
    assert REMINDER in run([user, tool(1), tool(2), tool(3)])
    assert REMINDER in run([user, tool(1), tool(2), user, tool(3)])
    assert REMINDER not in run([user, tool(1), tool(2), {'type': 'function_call_output', 'call_id': 'cosens_ctx_internal', 'output': 'ok'}])
    history = [user, assistant(1200), user, assistant(800), tool(1)]
    assert REMINDER in run(history)
    assert REMINDER not in run(history + [assistant(1), tool(2)])
    assert REMINDER in run(history + [assistant(2000), tool(2)])
    batch = [user, tool(1), tool(2), tool(3), tool(4)]
    assert run(batch).count(REMINDER) == 1
    next_call = {'type': 'function_call', 'call_id': '5'}
    assert REMINDER not in run(batch + [next_call, tool(5)])
    assert REMINDER in run(batch + [next_call, tool(5), tool(6)])
    assert REMINDER not in run(history + [next_call, tool(2)])
    assert run([user, assistant(2000), user, tool(1), tool(2), tool(3)]).count(REMINDER) == 1
    assert REMINDER in run([user, assistant(1999), user])
    assert REMINDER not in run([user, assistant(1000), user, assistant(999), tool(1)])
    assert CAPABILITY in run([user])
    assert REMINDER not in run([user, {'role': 'assistant', 'status': 'incomplete', 'content': 'x' * 2000}, tool(1)])
    assert remind({'input': [user]}, None, SimpleNamespace(learning=False)) == {'input': [user]}


def test_wrapper_sends_guidance_only_with_natural_calls():
    calls = []
    def create(**kwargs):
        calls.append(kwargs)
        return SimpleNamespace(output_text='x' * 5000)
    client = SimpleNamespace(responses=SimpleNamespace(create=create))
    wrapped = cosens(client, region='US', memory=False, recipes=False)
    wrapped.responses.create(input='hello', instructions='native')
    assert len(calls) == 1
    assert calls[0] == {'input': 'hello', 'instructions': 'native'}
    disabled = cosens(client, region='US', memory=False, recipes=False, learning=False)
    disabled.responses.create(input='hello')
    assert calls[-1] == {'input': 'hello'}


def test_capability_requires_registration_and_permitted_tool_choice():
    req = {'input': 'hello'}
    scope = SimpleNamespace(learning=True)
    assert remind(req, None, scope) is req
    assert remind(req, None, SimpleNamespace(learning=False), learning_tool_available=True) is req
    assert CAPABILITY in remind(req, None, scope, learning_tool_available=True)['instructions']
    for choice in ('none', {'type': 'function', 'name': 'other'}):
        prohibited = {**req, 'tool_choice': choice}
        assert remind(prohibited, None, scope, learning_tool_available=True) is prohibited
