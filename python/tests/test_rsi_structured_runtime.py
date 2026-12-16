"""Model-facing schemas and bounded evidence reads in the independent evaluator."""

import json
from contextlib import nullcontext
from io import BytesIO
from types import SimpleNamespace
from urllib.request import OpenerDirector

import pytest
from model_stream import stream_body

from cosens.rsi import runtime
from cosens.rsi.models import ModelConfig, ModelOutputError


@pytest.fixture
def chat(tmp_path, monkeypatch):
    def run(method, replies, *, text="write_output", context=None, limit=40):
        trace, path = tmp_path / "trace.json", tmp_path / "source.txt"
        path.write_text(text)
        files = [{
            "locator": "test/executor-trace.json", "role": "trace", "description": "Trace",
            "snapshot": str(path), "path": str(path), "size": len(text.encode()),
            "sha256": runtime.digest(text.encode()),
        }]
        requests = []

        def respond(self, request, timeout):
            requests.append(json.loads(request.data))
            calls = replies[len(requests) - 1]
            return BytesIO(stream_body({
                "role": "assistant",
                "tool_calls": [
                    {
                        "id": f"call-{len(requests)}-{index}", "type": "function",
                        "function": {"name": name, "arguments": json.dumps(args)},
                    }
                    for index, (name, args) in enumerate(calls)
                ],
            }))

        monkeypatch.setattr(OpenerDirector, "open", respond)
        monkeypatch.setattr(runtime, "model_headers", lambda _: {})
        monkeypatch.delenv("COSENS_RSI_WEB_SEARCH_API_KEY", raising=False)
        config = SimpleNamespace(model=ModelConfig(model="fixture"), recursion_limit=limit)
        client = runtime.ChatRuntime(SimpleNamespace(config=config), "owner", lambda: None)
        client.model_slot = nullcontext
        args = [] if method == "extract_feedback" else [context or {}]
        result = getattr(client, method)(*args, files, trace)
        return requests, result

    return run


def read(**kwargs):
    return "read_evidence", {"locator": "test/executor-trace.json", **kwargs}


def final(body):
    return [("Assessment", body)]


UNVERIFIABLE = {
    "verifiable": False, "reason": "Missing check result.",
    "scores": [{"criterion_id": "c", "status": "unverified", "score": None, "evidence": "No result."}],
}


def schema_and_prompt(request):
    tool = request["tools"][-1]["function"]
    assert "$ref" not in json.dumps(tool) and "$defs" not in json.dumps(tool)
    prompt = request["messages"][0]["content"]
    assert tool["name"] in prompt and "native JSON" in prompt
    return tool["parameters"]["properties"], prompt


def test_analysis_exposes_inline_criterion_and_rejects_misnested_output(chat):
    criterion = {"id": "c", "description": "Check the output.", "source": "task"}
    analysis = {
        "recipe_name": "Check", "sufficient_information": True,
        "rubrics": {"criteria": [criterion]},
        "task_presentation": {"language": "en", "missing_task": "Missing.", "no_output": "Empty."},
    }
    malformed = {
        "recipe_name": "Check", "sufficient_information": True,
        "rubrics": '{"criteria":[]},"task_presentation":{}',
    }
    requests, _ = chat("analyze", [
        [("Analysis", malformed)],
        [("Analysis", {**analysis, "rubrics": {"criteria": [{**criterion, "evidence_refs": []}]}})],
        [("Analysis", analysis)],
    ])
    fields, prompt = schema_and_prompt(requests[0])
    assert "task_presentation" in prompt and "attribution" in prompt
    assert list(fields)[-1] == "rubrics"
    assert "rubrics last" in requests[1]["messages"][-1]["content"]
    assert "criteria use evidence" in prompt and "evidence_refs" in prompt
    criterion = fields["rubrics"]["properties"]["criteria"]["items"]
    assert criterion["additionalProperties"] is False
    assert set(criterion["properties"]["evidence"]["items"]["required"]) == {"locator", "material_id"}
    assert "rubrics" in requests[1]["messages"][-1]["content"]
    assert "rubrics.criteria.0.evidence_refs" in requests[2]["messages"][-1]["content"]


def test_feedback_and_recipe_expose_different_evidence_shapes(chat):
    requests, _ = chat("extract_feedback", [[("FeedbackExtraction", {"items": []})]])
    fields, prompt = schema_and_prompt(requests[0])
    assert "evidence_refs" in prompt and "evidence_refs" in fields["items"]["items"]["required"]
    recipe = {
        "name": "Check", "description": "Check results.", "instructions": "Inspect outputs.",
        "patterns": [], "rules": [], "no_action": True,
    }
    requests, _ = chat("generate", [[("RecipeContent", recipe)]], context={"package_recipes": True})
    fields, prompt = schema_and_prompt(requests[0])
    for key, field in [("patterns", "evidence_locators"), ("rules", "source_pattern_ids")]:
        assert field in prompt and field in fields[key]["items"]["required"]
    assert "Never copy episode text" in prompt


def test_evaluator_stops_equivalent_searches_and_preserves_unverifiable(chat):
    requests, result = chat("assess", [
        [read(limit=6), read(offset=6)],
        [read(query="write_output")],
        [read(offset=1, limit=5)],
        final(UNVERIFIABLE),
    ])
    assert result == UNVERIFIABLE
    fields, prompt = schema_and_prompt(requests[0])
    assert "criterion_id" in prompt and "criterion_id" in fields["scores"]["items"]["required"]
    assert requests[2]["tool_choice"] == "auto"
    assert "Assessment" in requests[2]["messages"][-1]["content"]
    assert requests[3]["tool_choice"] == "required"
    assert [t["function"]["name"] for t in requests[3]["tools"]] == ["Assessment"]
    assert "verifiable=false" in requests[3]["messages"][-1]["content"]
    pages = [json.loads(m["content"]) for m in requests[3]["messages"] if m["role"] == "tool"]
    assert pages[2]["match_offset"] == 0
    assert all(p["text_omitted"] and "text" not in p for p in pages[2:])


def test_evaluator_allows_long_reads_and_resets_after_new_page(chat):
    n = runtime.EVIDENCE_PAGE_CHARS
    replies = [[read(offset=n * i)] for i in range(7)]
    replies += [[read(query="missing")], [read(offset=n * 7)], [read(offset=n * 7)]]
    requests, _ = chat("assess", [*replies, final(UNVERIFIABLE)], text="x" * (8 * n))
    assert all(r["tool_choice"] == "auto" for r in requests)


def test_evaluator_reserves_last_step_even_with_new_evidence(chat):
    requests, _ = chat("assess", [
        [read(limit=1, offset=i)] for i in range(3)
    ] + [final(UNVERIFIABLE)], limit=4)
    assert requests[-1]["tool_choice"] == "required"


def test_forced_assessment_rejects_more_reads_and_invalid_scores(chat, tmp_path):
    bad = {**UNVERIFIABLE, "scores": [{**UNVERIFIABLE["scores"][0], "score": 1}]}
    with pytest.raises(ModelOutputError, match="failed verification"):
        chat("assess", [[read(query="absent")], [read(query="again")], [read()], final(bad), final(bad)])
    trace = json.loads((tmp_path / "trace.json").read_text())
    assert len(trace["reads"]) == 2
    assert trace["structured_output_attempts"] == 3


def test_mixed_long_batch_counts_only_delivered_evidence(chat):
    n = runtime.EVIDENCE_PAGE_CHARS
    requests, _ = chat("assess", [
        [read(offset=0), read(offset=n), read(offset=n * 2)],
        [read(offset=0), read(query="absent"), read(offset=n), read(offset=n * 2)],
        [read(offset=0)],
        final(UNVERIFIABLE),
    ], text="a" * n + "b" * n + "c" * n)
    pages = [
        json.loads(m["content"]) for m in requests[2]["messages"] if m["role"] == "tool"
    ]
    assert pages[0]["text_omitted"] and pages[3]["text"] == "a" * n
    assert pages[5]["text_omitted"] and pages[6]["text_omitted"]
    assert requests[2]["messages"][-1]["role"] == "tool"
    assert requests[3]["tool_choice"] == "auto"
