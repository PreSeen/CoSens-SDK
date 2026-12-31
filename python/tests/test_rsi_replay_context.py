"""Replay the same two-turn, text-only desktop case as the TypeScript worker."""

import json
from pathlib import Path

import pytest
from learning_fixture import proposal

from cosens.rsi import RSIClient, runtime
from cosens.rsi.chat_completions import Assistant
from cosens.rsi.replay_context import replay_host, replay_user_request


RENEWAL = (
    "请完成客户续约风险评审，按客户编号列出所有近30天未登录的高风险客户，将名单写入 risk.md。\n\n"
    "客户编号,合同金额,续约日期,未登录天数,未结工单数\n"
    + "".join(f"C{i + 1:03d},120000,2026-12-25,{10 + i},04\n" for i in range(47))
)
EXPECTED = "\n".join(f"C{i:03d}" for i in range(21, 48))
COMMAND = "帮我生成Recipe吧"
REPLY = {"type": "assistant", "finish": "stop", "time": {"completed": 5}, "text": "Historical answer."}
IDLE = {"type": "idle", "outcome": "succeeded"}


def user(text, marked=False):
    metadata = {"friday.client": "desktop"}
    if marked:
        metadata["friday.intent"] = "recipe-authoring"
    return {"type": "user", "text": text, "metadata": metadata}


def transcript(*messages):
    return json.dumps({"version": 1, "feedback": "Historical feedback.", "messages": messages}, ensure_ascii=False)


def tool(name, arguments):
    return Assistant.model_validate({"role": "assistant", "tool_calls": [{
        "id": f"call_{name}", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)},
    }]})


def model(_settings, _headers, messages, definitions):
    names = {definition["function"]["name"] for definition in definitions}
    payload = json.loads(messages[1]["content"])
    catalog = payload["evidence_catalog"]
    if "FeedbackExtraction" in names:
        return tool("FeedbackExtraction", {"items": []})
    if "Analysis" in names:
        return tool("Analysis", {
            "recipe_name": "Review renewals", "sufficient_information": True,
            "rubrics": {"criteria": [
                {"id": "report", "description": "Provide a report", "source": "agent_inference"},
                {"id": "risk", "description": "Identify all at-risk customers", "source": "agent_inference"},
            ]},
        })
    if "RecipeContent" in names:
        return tool("RecipeContent", {
            **proposal(catalog), "name": "Review renewals", "description": "Review renewal risk.",
            "instructions": "Identify inactive customers and write the requested report.",
        })
    reads = [message["content"] for message in messages if message["role"] == "tool"]
    if "Assessment" in names:
        report = next(item for item in catalog if item["role"] == "artifact")
        if not reads:
            return tool("read_evidence", {"locator": report["locator"]})
        verified = json.loads(reads[0])["text"] == EXPECTED
        return tool("Assessment", {
            "verifiable": True, "reason": "Checked the report against inactive customers.",
            "scores": [
                {"criterion_id": "report", "score": 1, "evidence": report["locator"]},
                {"criterion_id": "risk", "status": "verified" if verified else "unverified",
                 "score": 1 if verified else None, "evidence": "Complete list" if verified else "Missing input"},
            ],
        })
    instruction = payload["context"]["test_task"]["instruction"]
    if catalog:
        if not reads:
            return tool("read_evidence", {"locator": catalog[0]["locator"]})
        instruction = json.loads(reads[0])["text"]
    if len(reads) > int(bool(catalog)):
        return Assistant(role="assistant", content="Done")
    ids = [row.split(",")[0] for row in instruction.splitlines()
           if row.startswith("C") and "," in row and int(row.split(",")[3]) >= 30]
    return tool("write_output", {"path": "risk.md", "content": "\n".join(ids) or "Missing data"})


@pytest.fixture
def replay(tmp_path, monkeypatch, isolated_experiences):
    monkeypatch.setattr(runtime, "request_completion", model)
    monkeypatch.setattr(runtime, "model_headers", lambda _: {})
    client = RSIClient(data_dir=tmp_path / "sdk", model_id="fixture", api_key="fixture",
                       base_url="http://127.0.0.1:1/v1", config={"auto_start": False})

    def run(context, key="friday-authoring:renewal", *, append=None, **evidence):
        path = tmp_path / "context.json"
        path.write_text(context, encoding="utf-8")
        job = client.execution_create(
            evidence={"context_path": str(path), "files": [], **evidence}, idempotency_key=key,
        )
        path.write_text("Replaced on disk", encoding="utf-8")
        if append:
            path.write_text(append, encoding="utf-8")
            client.execution_append_evidence(job["id"], evidence={"context_path": str(path), "files": []})
        client._queue.run_pending()
        result = client.execution_get(job["id"])
        assert result["status"] == "completed", result.get("error")
        return result, client.recipe_get(result["recipe_id"], version="latest")
    return run


def payload(trace):
    return json.loads(json.loads(Path(trace).read_text(encoding="utf-8"))["messages"][1]["content"])


@pytest.mark.parametrize("marked", [False, True])
def test_two_turn_replay_restores_business_input_and_publishes(replay, marked):
    assert len(RENEWAL) == 1441
    result, recipe = replay(transcript(user(RENEWAL), REPLY, IDLE, user(COMMAND, marked), REPLY))
    test = result["test_results"][0]
    executor = payload(test["trace_path"])
    assert executor["evidence_catalog"] == []
    instruction = executor["context"]["test_task"]["instruction"]
    assert instruction.partition("Original user request:\n")[2] == RENEWAL
    assert COMMAND not in instruction and "Historical" not in instruction
    assert payload(test["evaluator_trace_path"])["context"]["test_task"]["instruction"] == instruction
    assert Path(test["artifacts"][0]["path"]).read_text() == EXPECTED
    assert test["score"] == 1 and test["status"] == "passed"
    assert result["result"]["published"] is True
    assert recipe["active_version_id"] == result["recipe_version_id"]


@pytest.mark.parametrize("command", [
    COMMAND, "请帮我生成一个 Recipe！", "将上面的内容整理成配方", "Create a Recipe", "/rsi",
])
def test_only_creation_commands_inherit_the_previous_completed_task(command):
    prior = [user("Other task"), REPLY, IDLE, user(RENEWAL), REPLY]
    for marked in (False, True):
        assert replay_user_request(transcript(*prior, user(command, marked), REPLY), "friday") == RENEWAL
        mixed = f"{command}，根据这些数据处理：\n{RENEWAL}"
        assert replay_user_request(transcript(*prior, IDLE, user(mixed, marked), REPLY), "friday") == mixed
    continued = [*prior, IDLE, user(command), REPLY, IDLE, user("确认创建", True), REPLY]
    assert replay_user_request(transcript(*continued), "friday") == RENEWAL


def test_anchoring_and_synthetic_turns():
    prior = [user(RENEWAL), REPLY, IDLE]
    assert replay_user_request(transcript(*prior, user("/rsi 新任务", True), REPLY), "friday") == "新任务"
    assert replay_user_request(transcript(*prior, user("分析生成 Recipe 的成本"), REPLY), "friday") == "分析生成 Recipe 的成本"
    synthetic = {"type": "synthetic", "metadata": {"source": "subagent"}}
    assert replay_user_request(transcript(*prior, synthetic, REPLY, IDLE, user(COMMAND), REPLY), "friday") == RENEWAL
    for invalid in (
        [user("Incomplete")], [user("Failed"), {**REPLY, "error": "failed"}],
        [user("Failed"), REPLY, {"type": "idle", "outcome": "failed"}],
        [user("   "), REPLY], [user("invalid\0text"), REPLY],
        [{**user("Other client"), "metadata": {}}, REPLY], [{"type": "synthetic"}, REPLY],
    ):
        assert replay_user_request(transcript(*prior, *invalid, user(COMMAND), REPLY), "friday") is None
    assert replay_user_request(transcript(*prior, user(COMMAND), {**REPLY, "finish": "length"}), "friday") is None
    assert replay_user_request(transcript(*prior, user(COMMAND), REPLY), "other") is None


def test_append_does_not_replace_the_original_replay_input(replay):
    result, _ = replay(transcript(user(RENEWAL), REPLY, IDLE, user(COMMAND), REPLY),
                       append=transcript(user("Later task"), REPLY))
    task = payload(result["test_results"][0]["trace_path"])["context"]["test_task"]
    assert task["instruction"].endswith(RENEWAL)


def test_explicit_input_text_wins(replay):
    result, _ = replay(transcript(user("Different task"), REPLY, IDLE, user(COMMAND), REPLY), input_text=RENEWAL)
    test = result["test_results"][0]
    executor = payload(test["trace_path"])
    assert "Original user request" not in executor["context"]["test_task"]["instruction"]
    assert [f["role"] for f in executor["evidence_catalog"]] == ["input"]
    assert test["status"] == "passed"


def test_missing_task_does_not_run_or_publish(replay):
    result, recipe = replay(transcript(user(COMMAND, True), REPLY))
    test = result["test_results"][0]
    assert test["status"] == "unverifiable" and "input_text" in test["reason"]
    assert not test.get("trace_path") and not result["result"]["published"]
    assert recipe["active_version_id"] is None


def test_only_a_staged_cloud_task_input_takes_priority_over_the_transcript(tmp_path):
    # A regular attachment with the same basename is not an explicit task input.
    key = "friday-authoring:renewal"
    upload = tmp_path / "uploads" / ("a" * 40) / "0001-task-input.txt"
    staged = {"role": "input", "path": str(upload), "snapshot": str(tmp_path / "1.txt")}
    assert replay_host(key, [staged], tmp_path) is None
    ordinary = {**staged, "path": str(tmp_path / upload.name)}
    assert replay_host(key, [ordinary], tmp_path) == "friday"
    assert replay_host("other:friday-authoring:renewal", [], tmp_path) is None


def test_prior_turns_use_original_order_and_exclude_unselected_turns():
    context = transcript(user("Unrelated"), REPLY, IDLE, user("原始数据"), REPLY, IDLE,
                         user(COMMAND, True), REPLY, IDLE, user("Agrega gráficos"), REPLY, IDLE,
                         user("Also export CSV"), REPLY)
    assert replay_user_request(context, "friday", [9, 3]) == "原始数据\n\nAgrega gráficos\n\nAlso export CSV"
    assert replay_user_request(context, "friday", []) == "Also export CSV"
    for invalid in ([3, 3], [False], [6], [12], [99], ["3"]):
        assert replay_user_request(context, "friday", invalid) is None


def test_update_replays_selected_original_task_and_current_change_through_publication(replay, monkeypatch):
    change = "Keep the original row ordering."

    def select_prior(settings, headers, messages, definitions):
        result = model(settings, headers, messages, definitions)
        if any(d["function"]["name"] == "Analysis" for d in definitions):
            turns = json.loads(messages[1]["content"])["context"]["replay_turns"]
            assert [t["index"] for t in turns] == [0, 3, 9]
            function = result.tool_calls[0].function
            return tool("Analysis", {**json.loads(function.arguments), "replay_prior_turns": [3]})
        return result

    monkeypatch.setattr(runtime, "request_completion", select_prior)
    result, recipe = replay(transcript(user("Other task"), REPLY, IDLE, user(RENEWAL), REPLY, IDLE,
                                       user(COMMAND, True), REPLY, IDLE, user(change), REPLY))
    test = result["test_results"][0]
    for trace in (test["trace_path"], test["evaluator_trace_path"]):
        instruction = payload(trace)["context"]["test_task"]["instruction"]
        assert instruction.partition("Original user request:\n")[2] == RENEWAL + "\n\n" + change
    assert Path(test["artifacts"][0]["path"]).read_text() == EXPECTED
    assert test["status"] == "passed" and result["result"]["published"]
    assert recipe["active_version_id"] == result["recipe_version_id"]
