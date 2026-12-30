"""Model-facing schemas and bounded evidence reads in the RSI tool loop."""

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
    def run(method, replies, *, text="write_output", context=None, limit=40, verified=False, role="trace", alias=None):
        trace, path = tmp_path / "trace.json", tmp_path / "source.txt"
        path.write_text(text)
        files = [{
            "locator": "test/executor-trace.json", "role": role, "description": "Trace",
            "snapshot": str(path), "path": str(path), "size": len(text.encode()),
            "sha256": runtime.digest(text.encode()),
        }]
        if alias:
            files.append({**files[0], "locator": alias})
        if verified:
            files[0].update(role="artifact", verify_json_as="result.json")
        requests = []

        def respond(self, request, timeout):
            requests.append(json.loads(request.data))
            calls = replies[len(requests) - 1]
            return BytesIO(stream_body({
                "role": "assistant",
                "tool_calls": [
                    {
                        # Some providers number calls from zero on each turn.
                        "id": f"call-{index}", "type": "function",
                        "function": {"name": name, "arguments": json.dumps(args)},
                    }
                    for index, (name, args) in enumerate(calls)
                ],
            }))

        monkeypatch.setattr(OpenerDirector, "open", respond)
        monkeypatch.setattr(runtime, "model_headers", lambda _: {})
        monkeypatch.delenv("COSENS_RSI_WEB_SEARCH_API_KEY", raising=False)
        config = SimpleNamespace(
            model=ModelConfig(model="fixture"), recursion_limit=limit,
            max_file_bytes=1024, max_bundle_bytes=4096,
        )
        client = runtime.ChatRuntime(SimpleNamespace(config=config), "owner", lambda: None)
        client.model_slot = nullcontext
        args = [] if method == "extract_feedback" else [context or {}]
        if method == "diagnose":
            result = client.diagnose(context, trace)
        elif method == "execute":
            result = client.execute({"no_code_execution": True, **(context or {})}, files, tmp_path / "work", trace)
        else:
            result = getattr(client, method)(*args, files, trace)
        return requests, result

    return run


def read(**kwargs):
    return "read_evidence", {"locator": "test/executor-trace.json", **kwargs}


def tool_names(request):
    return [t["function"]["name"] for t in request["tools"]]


def read_pages(request):
    return [json.loads(m["content"]) for m in request["messages"] if m["role"] == "tool"]


def final(body):
    return [("Assessment", body)]


ANALYSIS = {
    "recipe_name": "Check", "sufficient_information": True,
    "rubrics": {"criteria": [{"id": "c", "description": "Check the output.", "source": "task"}]},
    "task_presentation": {"language": "en", "missing_task": "Missing.", "no_output": "Empty."},
}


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
    criterion = ANALYSIS["rubrics"]["criteria"][0]
    malformed = {
        "recipe_name": "Check", "sufficient_information": True,
        "rubrics": '{"criteria":[]},"task_presentation":{}',
    }
    requests, _ = chat("analyze", [
        [("Analysis", malformed)],
        [("Analysis", {**ANALYSIS, "rubrics": {"criteria": [{**criterion, "evidence_refs": []}]}})],
        [("Analysis", ANALYSIS)],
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
    assert "exact JSON field set" not in prompt
    requests, _ = chat("generate", [[("RecipeContent", recipe)]], verified=True)
    assert "exact JSON field set" in requests[0]["messages"][0]["content"]


@pytest.mark.parametrize("size", [128, 16385])
@pytest.mark.parametrize("method,context,name,body", [
    ("analyze", {}, "Analysis", ANALYSIS),
    ("analyze", {"recipe_name": "Check"}, "Analysis", {**ANALYSIS, "recipe_name": None}),
    ("extract_feedback", {}, "FeedbackExtraction", {"items": []}),
])
def test_analysis_stops_repeated_pages(chat, method, context, name, body, size):
    requests, _ = chat(method, [[read()]] * 3 + [[(name, body)]], context=context, text="x" * size)
    assert tool_names(requests[2]) == ["read_evidence", name]
    warning = requests[2]["messages"][-1]["content"]
    assert all(word in warning for word in ("No new evidence", "next_offset", name))
    assert tool_names(requests[3]) == [name] and requests[3]["tool_choice"] == "auto"
    prompt = requests[3]["messages"][-1]["content"]
    assert "two consecutive turns" in prompt and name in prompt
    first, second, third = read_pages(requests[3])
    assert first["text"] == "x" * min(size, runtime.EVIDENCE_PAGE_CHARS)
    assert all(p["text_omitted"] and "text" not in p for p in (second, third))


def test_analysis_rejects_further_reads_and_mixed_submissions(chat, tmp_path):
    replies = [[read()]] * 40
    replies[4] = [read(), ("Analysis", ANALYSIS)]
    with pytest.raises(ModelOutputError, match="failed verification"):
        chat("analyze", replies)
    trace = json.loads((tmp_path / "trace.json").read_text())
    assert len(trace["reads"]) == 3 and trace["structured_output_attempts"] == 3
    assert sum(m["role"] == "assistant" for m in trace["messages"]) == 6


@pytest.mark.parametrize("limit", [4, 40])
def test_analysis_reaches_tail_and_reserves_last_turn(chat, limit):
    n = runtime.EVIDENCE_PAGE_CHARS
    requests, _ = chat("analyze", [
        [read()], [read(offset=n)], [read(offset=2 * n)], [("Analysis", ANALYSIS)],
    ], text="x" * (2 * n) + "!", limit=limit)
    assert read_pages(requests[-1])[-1]["text"] == "!"
    assert tool_names(requests[-1]) == (["Analysis"] if limit == 4 else ["read_evidence", "Analysis"])


def test_analysis_counts_new_ranges_once_per_turn_across_searches(chat):
    requests, _ = chat("analyze", [
        [read(limit=6)], [read(query="absent")], [read(limit=1), read(offset=4)],
        [read(query="write_output")], [read(offset=2, limit=3)], [("Analysis", ANALYSIS)],
    ])
    assert requests[2]["messages"][-1]["role"] == "user"
    assert requests[3]["messages"][-1]["role"] == "tool"
    assert "read_evidence" in tool_names(requests[4])
    assert tool_names(requests[5]) == ["Analysis"]


@pytest.mark.parametrize("batch", [False, True])
@pytest.mark.parametrize("revisit", [{}, {"offset": 2, "limit": 50}, {"query": "a", "limit": 50}])
def test_analysis_revisits_old_page_without_displacing_correction(chat, batch, revisit):
    n = runtime.EVIDENCE_PAGE_CHARS
    pages = [read(offset=i * n) for i in range(3)]
    initial = [pages] if batch else [[page] for page in pages]
    requests, _ = chat("analyze", [
        *initial, [read()], [read(**revisit)], [("Analysis", ANALYSIS)],
    ], text="a" * n + "b" * n + "CORRECTION")
    # In a batch the first page was hidden before delivery, so only its last read is a repeat.
    assert ("read_evidence" in tool_names(requests[-1])) is batch
    results = read_pages(requests[-1])
    assert [p["text"] for p in results if "text" in p] == ["CORRECTION", "a" * n]
    assert results[-1]["text_omitted"]
    assert results[-1]["end_offset"] == revisit.get("offset", 0) + revisit.get("limit", n)
    if "query" in revisit:
        assert results[-1]["match_offset"] == 0


def test_analysis_refreshes_containing_page_in_batch_per_locator(chat):
    other = "test/other.txt"
    requests, _ = chat("analyze", [
        [read(limit=8), read(locator=other, limit=8), read(offset=2, limit=3)],
        [read(query="missing")],
        [read(offset=6, limit=4)],
        [read(locator=other, offset=1, limit=2)],
        [read(locator=other, offset=1, limit=1)],
        [("Analysis", ANALYSIS)],
    ], text="0123456789" * 1000, alias=other)
    first, second, subset = read_pages(requests[1])
    assert first["text"] == second["text"] == "01234567"
    assert subset["text_omitted"]
    # The subset refreshed the first page. Partial overlap adds two characters and resets the warning.
    pages = read_pages(requests[3])
    assert pages[0]["text"] == "01234567" and pages[1]["text_omitted"]
    assert pages[-1]["text"] == "6789" and requests[3]["messages"][-1]["role"] == "tool"
    # The evicted file can be read again, but its previously seen characters don't count as progress.
    assert read_pages(requests[4])[-1]["text"] == "12"
    assert "read_evidence" in tool_names(requests[4])
    assert tool_names(requests[5]) == ["Analysis"]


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
    assert tool_names(requests[3]) == ["Assessment"]
    assert "verifiable=false" in requests[3]["messages"][-1]["content"]
    pages = read_pages(requests[3])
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
    pages = read_pages(requests[2])
    assert pages[0]["text_omitted"] and pages[3]["text"] == "a" * n
    assert pages[5]["text_omitted"] and pages[6]["text_omitted"]
    assert requests[2]["messages"][-1]["role"] == "tool"
    assert requests[3]["tool_choice"] == "auto"


def test_executor_stops_alternating_duplicate_results_without_claiming_completion(chat, tmp_path):
    write = ("write_output", {"path": "report.json", "content": "{}"})
    inspect = ("read_output", {"path": "report.json"})
    requests, result = chat("execute", [[write], [inspect], [write], [inspect], []])
    assert len(requests) == 4
    assert "No new evidence or output" in requests[-1]["messages"][-1]["content"]
    assert "completion was not confirmed" in result["summary"]
    assert (tmp_path / "work/report.json").read_text() == "{}"
    trace = json.loads((tmp_path / "trace.json").read_text())
    assert trace["stop_reason"] == "repeated_tool_results"
    assert trace["messages"][-1]["role"] == "tool"


def test_executor_new_content_or_path_resets_whole_turn_counter(chat, tmp_path):
    def write(path, text):
        return "write_output", {"path": path, "content": text}

    a, b, c = write("a", "one"), write("a", "two"), write("b", "two")
    requests, _ = chat("execute", [[a], [a], [a, b], [b], [c], [c], [read()], [read()], []])
    assert len(requests) == 9
    assert (tmp_path / "work/a").read_text() == (tmp_path / "work/b").read_text() == "two"
    assert "stop_reason" not in json.loads((tmp_path / "trace.json").read_text())
    warnings = [m for m in requests[-1]["messages"] if m["role"] == "user" and "No new evidence" in m["content"]]
    assert len(warnings) == 4


def test_executor_does_not_count_hidden_pages_as_already_read(chat):
    n = runtime.EVIDENCE_PAGE_CHARS
    requests, _ = chat("execute", [
        [read(offset=i * n) for i in range(4)],
        [read(offset=0)], [read(offset=n)], [],
    ], text="x" * (4 * n))
    assert len(requests) == 4
    assert not any("No new evidence or output" in m["content"] for m in requests[-1]["messages"] if m["role"] == "user")


def test_executor_empty_searches_do_not_hide_new_pages(chat):
    n = runtime.EVIDENCE_PAGE_CHARS
    requests, _ = chat("execute", [
        [read(offset=i * n), read(query="absent"), read(query="missing")] for i in range(3)
    ] + [[]], text="x" * (3 * n))
    assert len(requests) == 4
    assert not any("No new evidence or output" in m["content"] for m in requests[-1]["messages"] if m["role"] == "user")


def test_replay_argument_error_names_only_declared_fields(chat):
    requests, _ = chat("execute", [[("write_output", {"path": 77, "content": 1, "secret_key": "private"})], []])
    diagnostic = requests[-1]["messages"][-1]["content"]
    assert "path" in diagnostic and "content" in diagnostic
    assert all(value not in diagnostic for value in ("secret_key", "private", "77"))


def test_compiler_sees_current_constraints_and_scope(chat):
    recipe = {"name": "Check", "description": "Inspect", "instructions": "Check", "patterns": [],
              "rules": [], "no_action": True}
    requests, _ = chat("generate", [[("RecipeContent", recipe)]], context={"experience_learning": {
        "environment_constraints": ["scripts_disabled", "package_read_only"],
    }})
    fields, prompt = schema_and_prompt(requests[0])
    assert "do_not_apply_when" in fields["rules"]["items"]["required"]
    assert "do_not_apply_when" in prompt and "read-only" in prompt and "cannot run scripts" in prompt

def test_strict_json_keeps_extra_analysis_in_separate_files(chat):
    requests, _ = chat("execute", [[]], context={"environment_constraints": ["strict_json"]})
    prompt = requests[0]["messages"][0]["content"]
    assert "separate file" in prompt and "additional fields" in prompt


def test_diagnosis_has_no_evidence_access(chat):
    diagnosis = dict(drop_rule_ids=["a", "b"], reason="Conflicting rounding.")
    requests, result = chat("diagnose", [[("RegressionDiagnosis", diagnosis)]], context={"rules": []})
    assert [tool["function"]["name"] for tool in requests[0]["tools"]] == ["RegressionDiagnosis"]
    assert "executor-trace" not in str(requests)
    assert result == diagnosis


@pytest.mark.parametrize("role,text,inline", [
    ("input", "small", True), ("artifact", "actual", True),
    ("trace", "trace", False), ("input", "x" * 8193, False),
    ("input", "\x00", False), ("input", '"' * 5000, False),
], ids=["input", "output", "trace", "large", "binary", "escaped"])
def test_only_confirmation_inlines_bounded_text(chat, role, text, inline):
    for confirm in (False, True):
        requests, _ = chat("assess", [final(UNVERIFIABLE)], context={"confirmation": confirm},
                           role=role, text=text)
        payload = json.loads(requests[0]["messages"][1]["content"])
        assert "confirmation" not in payload["context"]
        assert payload["evidence_catalog"][0].get("text") == (text if confirm and inline else None)
        assert requests[0]["tools"][0]["function"]["name"] == "read_evidence"


def test_confirmation_catalog_shares_budget_and_checks_snapshot_integrity(tmp_path):
    path = tmp_path / "input"
    data = b"x" * 4096
    path.write_bytes(data)
    file = dict(snapshot=str(path), role="input", size=len(data), sha256=runtime.digest(data))
    files = [dict(file, role="artifact"), dict(file, verify_json_as="result.json"), file, file]
    catalog = [{} for _ in files]
    runtime.inline_replay_text(files, catalog, evaluating=False)
    assert catalog == [{}, {}, {"text": data.decode()}, {}]
    path.write_bytes(b"y" * len(data))
    with pytest.raises(ValueError, match="integrity"):
        runtime.inline_replay_text([file], [{}], evaluating=False)


@pytest.mark.parametrize("role", ["recipe", "input"])
def test_generation_corrects_invalid_pattern_locator_before_acceptance(chat, role):
    locator = "test/executor-trace.json" if role == "recipe" else "private-foreign-locator"
    pattern = dict(id="p", kind="failure_pattern", situation="test", root_cause="cause",
                   action="verify", evidence_locators=[locator])
    base = dict(name="Example", description="Check results.", instructions="Inspect outputs.",
                patterns=[], rules=[], no_action=True)
    requests, accepted = chat("generate", [
        [("RecipeContent", dict(base, patterns=[pattern]))], [("RecipeContent", base)],
    ], role=role, context={"package_recipes": True})
    feedback = requests[1]["messages"][-1]["content"]
    assert "patterns.0.evidence_locators" in feedback and locator not in feedback
    assert accepted["patterns"] == []
