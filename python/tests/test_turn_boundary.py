from cosens.turn_boundary import parse_turn


def test_latest_user_text_and_tool_continuation():
    turn = parse_turn({"messages": [{"role": "user", "content": "old"}, {"role": "assistant", "content": "done"}, {"role": "user", "content": "new"}]})
    assert turn.text == "new"
    assert not turn.continuation
    assert parse_turn({"messages": [{"role": "user", "content": "new"}, {"role": "tool", "content": "ok"}]}).continuation


def test_responses_input():
    assert parse_turn({"input": "hello"}).text == "hello"
    assert parse_turn({"input": [{"type": "function_call_output", "call_id": "c", "output": "ok"}]}).continuation
