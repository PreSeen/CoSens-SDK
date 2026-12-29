"""Real graph, deterministic executor and mocked Memory HTTP boundary."""

import json
from functools import partial

import httpx
import pytest

from cosens.rsi._queue_client import RSIClient
from cosens.rsi.engine import Engine
from cosens.rsi.experience import MemoryExperiences, wins
from test_rsi_v2 import FileRuntime, material, policy, settings


@pytest.fixture
def client(tmp_path):
    return RSIClient(data_dir=tmp_path / "db", config=settings(), auto_start=False)


@pytest.fixture
def events(monkeypatch):
    writes = []

    def respond(request):
        assert request.headers["authorization"] == "Bearer fixture-key"
        body = json.loads(request.content)
        if request.url.path == "/api/memory/experiences/search":
            assert body == {"limit": 8, "query": "Output 42"}
            return httpx.Response(200, json={"items": [{"experience_id": "legacy", "situation": "Output",
                                                  "action": "Verify", "result": "Correct"}] + [
                {"experience_id": key, "situation": "Text output", "action": "Check format",
                 "context": {"episodes": [{"uuid": "ep-prior", "text": "Private recalled detail"}],
                             "entities": [{"uuid": "ent-prior", "name": "Private customer"}],
                             "related_experience_ids": ["exp-related"]},
                 "pattern": {"revision": 3, "kind": "failure_pattern", "status": status,
                          "root_cause": "Formatting", "recurrence_count": 2, "side_effect_notes": []}}
                for key, status in [("exp_old", "addressed"), ("exp_format", "persistent")]
            ]})
        assert request.url.path == "/api/memory/experiences/batch"
        if not body["validate_only"]:
            writes.extend(body["items"])
        return httpx.Response(200, json={"items": [
            {"experience_id": item["experience_id"], "revision": item["pattern"]["expected_revision"] + 1}
            for item in body["items"]
        ]})

    monkeypatch.setenv("COSENS_API_KEY", "fixture-key")
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(respond)))
    return writes


class LearningRuntime(FileRuntime):
    def generate(self, context, files, trace_path):
        recalled = context["experience_learning"]["recalled"]
        assert [item["experience_id"] for item in recalled] == ["exp_format", "legacy", "exp_old"]
        assert recalled[0]["context"]["episodes"][0]["text"] == "Private recalled detail"
        assert recalled[1]["result"] == "Correct" and "pattern" not in recalled[1]
        content = super().generate(context, files, trace_path)
        return dict(content, no_action=False, patterns=[{
            "id": "exp_format", "kind": "failure_pattern", "situation": "Numeric output",
            "root_cause": "Inconsistent serialization", "action": "Check decimal notation",
            "evidence_locators": [files[0]["locator"]],
        }], rules=[{"id": "format", "when": "writing numbers", "do_not_apply_when": "writing labels",
                   "instruction": "Check decimal notation", "source_pattern_ids": ["exp_format"]}])

    def execute(self, context, files, workspace, trace_path):
        assert "exp_format" not in json.dumps(context)
        assert "ep-prior" not in json.dumps(context) and "Private recalled detail" not in json.dumps(context)
        assert "experience_learning" not in context
        assert set(context["recipe"]) == {"name", "description", "instructions"}
        return super().execute(context, files, workspace, trace_path)


def learn(client, tmp_path, runtime, base=None):
    execution = client.execution_create(
        material_ids=[material(client, tmp_path)["id"]], policy=policy(),
        base_recipe_version_id=base,
    )
    client.run_pending(runtime=runtime)
    return client.execution_get(execution["id"])


def test_paired_replay_keeps_ties_and_skips_unchanged_rules(client, tmp_path, events):
    first = learn(client, tmp_path, LearningRuntime())
    assert first["status"] == "completed", first["error"]
    assert first["result"]["published"]
    assert first["result"]["learning_decision"] == "promote"
    assert events[0]["pattern"]["expected_revision"] == 3
    assert events[0]["pattern"]["outcome"] == "observed"
    assert events[0]["pattern"]["attribution"][0]["verdict"] == "neutral"
    assert events[0]["pattern"]["recipe_id"] == first["recipe_id"]
    assert events[0]["pattern"]["recipe_version_id"] == first["recipe_version_id"]
    assert "episode_uuids" not in events[0]["pattern"]
    version = first["recipe_version_id"]
    second = learn(client, tmp_path, LearningRuntime(), version)
    assert second["status"] == "completed", second["error"]
    assert not second["result"]["published"]
    assert second["result"]["learning_decision"] == "keep"
    assert [t["score"] for t in second["test_results"]] == [1, 1]
    assert len({t["rubrics_version_id"] for t in second["test_results"]}) == 1
    assert client.recipe_get(first["recipe_id"])["active_version_id"] == version
    # The previously open pattern remains an observation, with no second ablation.
    assert len(events) == 2
    assert events[-1]["pattern"]["outcome"] == "observed"
    assert not events[-1]["pattern"]["published"]
    assert events[-1]["pattern"]["attribution"][0]["verdict"] == "inconclusive"
    assert "comparison_version_id" not in events[-1]["pattern"]["attribution"][0]
    assert "exp_old" not in str(second["test_results"])


class TwoRuleRuntime(LearningRuntime):
    def generate(self, *args):
        data = super().generate(*args)
        data["rules"].append(dict(data["rules"][0], id="save", when="writing the final answer",
                                  instruction="Save the verified answer"))
        return data


def test_ablation_only_changes_the_rule(client, tmp_path, events):
    class FormattingRegression(TwoRuleRuntime):
        def execute(self, context, *args):
            self.output = "42.0" if "Check decimal" in context["recipe"]["instructions"] else "42"
            return super().execute(context, *args)

    result = learn(client, tmp_path, FormattingRegression())
    assert result["status"] == "completed", result["error"]
    full, reduced = result["test_results"]
    assert [full["status"], reduced["status"]] == ["failed", "passed"]
    assert result["recipe_version_id"] == reduced["version_id"]
    assert result["result"]["published"]
    assert events[0]["pattern"]["outcome"] == "harmful"
    assert events[0]["pattern"]["recipe_version_id"] == full["version_id"]
    assert events[0]["pattern"]["note"]


def test_no_action_reuses_base(client, tmp_path, events):
    class Same(LearningRuntime):
        def generate(self, *args):
            return dict(super().generate(*args), no_action=True, rules=[])

    first = learn(client, tmp_path, LearningRuntime())
    second = learn(client, tmp_path, Same(), first["recipe_version_id"])
    assert second["status"] == "completed", second["error"]
    assert second["recipe_version_id"] == first["recipe_version_id"]
    assert not second["result"]["published"]
    assert second["result"]["learning_decision"] == "no_action"
    assert not second["test_results"]
    assert len(events) == 1


def test_unverified_required_score_does_not_publish_or_write(client, tmp_path, events):
    class Partial(LearningRuntime):
        def assess(self, *args):
            assessment = super().assess(*args)
            assessment["scores"][0]["score"] = None
            return assessment

    result = learn(client, tmp_path, Partial())
    assert result["status"] == "completed", result["error"]
    assert result["result"]["test_status"] == "unverifiable"
    assert not result["result"]["published"]
    assert events == []


def test_unrelated_evidence_is_rejected(client, tmp_path, events):
    class BadReference(LearningRuntime):
        def generate(self, *args):
            proposal = super().generate(*args)
            proposal["patterns"][0]["evidence_locators"] = ["test/answer.txt"]
            return proposal

    result = learn(client, tmp_path, BadReference())
    assert result["status"] == "failed"
    assert not result["test_results"] and not events


def test_guard_against_individual_score_regression():
    def result(a, b):
        return {"score": (a + b) / 2, "status": "passed", "scores": [
            {"criterion_id": "a", "score": a}, {"criterion_id": "b", "score": b},
        ]}

    assert not wins(result(1, .9), result(.8, 1))
    assert wins(result(1, 1), result(.8, 1))


def test_memory_region_is_explicit(monkeypatch):
    monkeypatch.setenv("COSENS_API_KEY", "memory-key")
    monkeypatch.setenv("RSI_MODEL_API_KEY", "model-key")
    assert MemoryExperiences("CN").options == {
        "base_url": "https://friday-rsi-cn.stardust-ai.com/api/memory", "api_key": "memory-key",
    }


def test_public_create_pins_memory_region_and_replays(tmp_path):
    from cosens.rsi import RSIClient as PublicClient

    context = tmp_path / "context.txt"
    context.write_text("Write an answer")
    local = PublicClient(data_dir=tmp_path / "db", region="CN", config={"auto_start": False},
                         model_id="test", api_key="fixture", base_url="https://model.example")
    request = dict(evidence={"context_path": str(context), "files": []}, idempotency_key="case")
    public = local.execution_create(**request)
    assert "experience_mode" not in public
    assert local._queue.execution_get(public["id"])["memory_region"] == "CN"
    assert local.execution_create(**request)["id"] == public["id"]


def test_memory_conflict_does_not_activate_candidate(client, tmp_path, events, monkeypatch):
    from cosens import MemoryError as MemoryRequestError

    def conflict(self, payload, *, validate_only):
        assert validate_only
        raise MemoryRequestError("sensitive upstream message", status=409)

    monkeypatch.setattr(MemoryExperiences, "batch", conflict)
    result = learn(client, tmp_path, LearningRuntime())
    assert result["status"] == "failed"
    assert result["error"]["code"] == "memory_conflict"
    assert "sensitive" not in str(result["error"])
    assert client.store.get(result["recipe_id"], "recipe")["active_version_id"] is None


def test_stale_incumbent_blocks_writes_and_publication(client, tmp_path, events):
    class ConcurrentChange(LearningRuntime):
        def assess(self, *args):
            with client.store.transaction() as conn:
                recipe = client.recipe_list()[0]
                version = client.store.append_version(conn, recipe, {
                    "name": "Other", "description": "Concurrent update", "instructions": "New procedure",
                })
                assert client.store.publish_recipe_version(conn, recipe["id"], version["id"])
            return super().assess(*args)

    result = learn(client, tmp_path, ConcurrentChange())
    assert result["status"] == "failed"
    assert result["error"]["code"] == "conflict", result["error"]
    assert not events


@pytest.mark.parametrize("action", ["Verify", "Changed"])
def test_ordinary_experience_keeps_its_identity_and_content(client, tmp_path, events, action):
    class Match(LearningRuntime):
        def generate(self, *args):
            result = super().generate(*args)
            result["patterns"][0].update(id="legacy", situation="Output", action=action)
            result["rules"][0]["source_pattern_ids"] = ["legacy"]
            return result

    result = learn(client, tmp_path, Match())
    if action == "Changed":
        assert result["error"]["code"] == "invalid_model_output"
        assert not events and not result["test_results"]
    else:
        assert result["result"]["published"]
        event, = events
        assert event["experience_id"] == "legacy"
        assert event["pattern"]["expected_revision"] == 0
        assert "result" not in event


def test_explicit_replay_does_not_access_memory(client, tmp_path, events, monkeypatch):
    from cosens.rsi.engine import Engine

    first = learn(client, tmp_path, LearningRuntime())
    monkeypatch.setattr(Engine, "experience_store", lambda *_: pytest.fail("explicit replay requested Memory"))
    queued = client.execution_create(material_ids=[material(client, tmp_path)["id"]], policy=policy())
    client.recipe_test(execution_id=queued["id"], recipe_id=first["recipe_id"],
                       version_id=first["recipe_version_id"], rubrics_version_id=first["rubrics_version_id"])
    client.run_pending(runtime=FileRuntime())
    result = client.execution_get(queued["id"])
    assert result["result"]["test_status"] == "passed"
    assert "learning_decision" not in result["result"]
    assert len(events) == 1


def test_host_episode_ids_are_part_of_the_request_and_survive_restart(tmp_path, events):
    from cosens.rsi import RSIClient as PublicClient
    from cosens.rsi.models import Conflict

    context = tmp_path / "context.txt"
    context.write_text("Write an answer")
    local = PublicClient(data_dir=tmp_path / "db", config={"auto_start": False},
                         model_id="test", api_key="fixture", base_url="https://model.example")
    evidence = {"context_path": str(context), "files": [], "episode_uuids": ["host-ep"]}
    public = local.execution_create(evidence=evidence, idempotency_key="case")
    with pytest.raises(Conflict):
        local.execution_create(evidence={**evidence, "episode_uuids": ["other"]}, idempotency_key="case")
    restarted = local.task_restart(public["id"], idempotency_key="retry")
    queue = local._queue
    assert queue.execution_get(restarted["execution_id"])["episode_uuids"] == ["host-ep"]
    queue.run_pending(runtime=LearningRuntime(questions=True))
    assert not events
    question = queue.execution_get(restarted["execution_id"])["questions"][0]
    continuation = queue.execution_clarification_answer(
        restarted["execution_id"], question_id=question["id"], question_revision=question["revision"],
        selected_option_ids=["decimal"],
    )
    child = queue.execution_get(continuation["continuation_execution_id"])
    assert child["episode_uuids"] == ["host-ep"]
    queue.run_pending(runtime=LearningRuntime())
    assert events[0]["pattern"]["episode_uuids"] == ["host-ep"]


@pytest.mark.parametrize("private", ["Private recalled detail", "Private customer", "ep-prior", "ent-prior", "exp-related", "scripts_disabled", "strict_json"])
def test_recalled_context_cannot_be_copied_into_recipe(client, tmp_path, events, private):
    class Leaking(LearningRuntime):
        def generate(self, *args):
            return dict(super().generate(*args), instructions=f"Use {private}")

    result = learn(client, tmp_path, Leaking())
    assert result["status"] == "failed"
    assert not result["test_results"] and not events


def test_paired_rule_credit_is_per_rule_and_feedback_is_one_batch(client, tmp_path, events, monkeypatch):
    class TwoRules(LearningRuntime):
        def generate(self, *args):
            data = super().generate(*args)
            data["patterns"].append({**data["patterns"][0], "id": "other", "action": "Check whitespace"})
            data["rules"].append({**data["rules"][0], "id": "spaces", "instruction": "Check whitespace",
                                  "source_pattern_ids": ["other"]})
            return data

        def execute(self, context, *args):
            self.output = "42" if "Check decimal notation" in context["recipe"]["instructions"] else "42.0"
            return super().execute(context, *args)

    calls = []
    original = MemoryExperiences.batch

    def observe(self, items, *, validate_only):
        calls.append((validate_only, len(items), client.recipe_list()[0]["active_version_id"]))
        return original(self, items, validate_only=validate_only)

    monkeypatch.setattr(MemoryExperiences, "batch", observe)
    runtime = TwoRules()
    result = learn(client, tmp_path, runtime)
    assert result["status"] == "completed", result["error"]
    selected = result["recipe_version_id"]
    assert calls == [(True, 2, None), (False, 2, selected)]
    assert len(runtime.test_catalogs) == 3
    assert [row["pattern"]["outcome"] for row in events] == ["accepted", "observed"]
    assert [row["pattern"]["attribution"][0]["verdict"] for row in events] == ["helpful", "neutral"]
    assert all(row["pattern"]["published"] for row in events)
    assert len({row["pattern"]["attribution"][0]["comparison_version_id"] for row in events}) == 2
    assert client.recipe_get(result["recipe_id"])["latest_version_id"] == selected


def test_failed_activation_never_sends_memory(client, tmp_path, events, monkeypatch):
    monkeypatch.setattr(type(client.store), "publish_recipe_version", lambda *args: False)
    result = learn(client, tmp_path, LearningRuntime())
    assert result["status"] == "failed"
    assert not events


def test_publication_retry_resumes_only_the_atomic_batch(client, tmp_path, events, monkeypatch):
    from cosens import MemoryError as RequestError
    original = MemoryExperiences.batch
    attempts = []

    def lost_ack(self, items, *, validate_only):
        if not validate_only:
            attempts.append(items)
            if len(attempts) == 1:
                raise RequestError("lost receipt", status=503)
        return original(self, items, validate_only=validate_only)

    monkeypatch.setattr(MemoryExperiences, "batch", lost_ack)
    agent = LearningRuntime()
    failed = learn(client, tmp_path, agent)
    assert failed["status"] == "failed"
    assert failed["result"]["published"]
    assert failed["result"]["feedback_pending"]
    assert not events
    monkeypatch.setenv("RSI_MODEL_API_KEY", "fixture")
    for checkpoint in client.data_dir.rglob("checkpoints-*.sqlite3"):
        checkpoint.unlink()
    # Keep the second worker in this process, but use the public retry path to requeue.
    monkeypatch.setattr(client, "recover", lambda **kwargs: {"started": 0})
    receipt = RSIClient.recover(client, recipe_id=failed["recipe_id"], retry_key="finish-memory")
    assert receipt["execution_id"] == failed["id"]
    client.run_pending(runtime=agent)
    done = client.execution_get(failed["id"])
    assert done["status"] == "completed", done["error"]
    assert not done["result"].get("feedback_pending")
    assert len(attempts) == 2 and attempts[0] == attempts[1]
    assert agent.generation_count == 1 and len(events) == 1


def test_feedback_compares_identical_criteria_and_objective_checks():
    from cosens.rsi.experience import contribution

    full = dict(status="passed", score=1, scores=[{"criterion_id": "a", "score": 1}],
                checks=[{"passed": True}])
    missing = {**full, "scores": full["scores"] + [{"criterion_id": "b", "score": None}]}
    assert contribution(full, missing) == "inconclusive"
    assert contribution(full, {**full, "checks": []}) == "inconclusive"
    assert not wins({**full, "checks": []}, {**full, "score": .5})
    assert contribution(full, {**full, "status": "unverifiable"}) == "inconclusive"


def test_shared_rule_gain_does_not_verify_each_source_or_erase_past_success():
    from cosens.rsi.experience import events as feedback

    full = dict(version_id="published", status="passed", score=1, checks=[], scores=[])
    trial = {**full, "version_id": "reduced", "score": .5}
    state = dict(execution_id="execution", recipe_id="recipe", input_revision=1, round=1)
    plan = dict(patterns=[dict(id=k, kind="failure_pattern", situation="formatting", action="check",
                               root_cause="inconsistent output") for k in ("old", "new")],
                rules=[dict(id="r", when="a", do_not_apply_when="b", instruction="c", source_pattern_ids=["old", "new"])],
                verified=["old"], revisions={"old": 3})
    event, = feedback(state, plan, True, full, full, {"r": trial}, None)
    assert event["experience_id"] != "old"
    assert event["pattern"]["outcome"] == "observed"
    assert event["pattern"]["attribution"][0]["verdict"] == "helpful"


@pytest.mark.parametrize("output,passed", [
    ('{"amount":42,"stale_event_ids":["evt_01","evt_02"]}', True),
    ('{"amount":42,"stale_event_ids":["evt_01"]}', False),
    ('{"amount":42,"stale_event_ids":["evt_02","evt_01"]}', False),
    ('{"amount":"42","stale_event_ids":["evt_01","evt_02"]}', False),
    ('{"amount":42,"amount":42,"stale_event_ids":["evt_01","evt_02"]}', False),
    ("invalid", False),
    ('```json\n{"amount":42,"stale_event_ids":["evt_01","evt_02"]}\n```', False),
])
def test_host_json_verification_overrides_perfect_model(client, tmp_path, events, output, passed):
    reference = tmp_path / "confirmed.json"
    reference.write_text('{"stale_event_ids": ["evt_01", "evt_02"], "amount": 42}')
    context = tmp_path / "context.txt"
    context.write_text("Calculate the result")
    job = client.execution_create_with_evidence(
        evidence={"context_path": str(context), "files": [
            {"path": str(reference), "role": "artifact", "verify_json_as": "answer.txt"},
        ]}, confirmation_ref="verified", idempotency_key="verified", base=None,
    )
    reference.write_text("{}")
    class JsonRuntime(LearningRuntime):
        def execute(self, context, *args):
            instructions = context["recipe"]["instructions"]
            assert instructions.count("write only the raw JSON value") == 1
            assert instructions.index("Final delivery check") > instructions.rfind("- When ")
            assert instructions.endswith("or trailing text.")
            assert "separate file" in instructions
            assert "confirmed.json" not in instructions
            assert "strict_json" in context["environment_constraints"]
            return super().execute(context, *args)

    runtime = JsonRuntime(output=output)
    client.run_pending(runtime=runtime)
    result = client.execution_get(job["id"])
    assert result["status"] == "completed", result["error"]
    assert result["result"]["published"] is passed
    test = result["test_results"][0]
    assert test["score"] == 1
    assert test["checks"][0]["passed"] is passed
    assert "evt_02" not in json.dumps(test["checks"])
    assert all(not catalog for catalog in runtime.test_catalogs)
    if not passed:
        assert test["status"] == "failed" and "answer.txt" in test["reason"]


@pytest.mark.parametrize("filename,declared,request_text,completes", [
    ("report.json", True, "Calculate the amount", True),
    ("report.json", False, "Save report.json", True),
    ("report.json", False, "Save old-report.json", False),
    ("confirmed.json", True, "Save report.json", False),
])
def test_rules_may_name_only_declared_or_requested_files(
    client, tmp_path, events, filename, declared, request_text, completes,
):
    reference = tmp_path / filename
    reference.write_text('{"amount": 42}')
    context = tmp_path / "context.txt"
    context.write_text("Deliver the amount")
    job = client.execution_create_with_evidence(
        evidence={"context_path": str(context), "files": [
            {"path": str(reference), "role": "artifact"} | ({"verify_json_as": "report.json"} if declared else {}),
        ]}, input_text=request_text, confirmation_ref="named", idempotency_key="named", base=None,
    )

    class NamingRuntime(LearningRuntime):
        def extract_feedback(self, files, trace_path):
            return {"items": [{"kind": "requirement", "rule": f"Deliver {filename} as raw JSON",
                               "evidence_refs": [{"material_id": files[0]["locator"].split("/")[0],
                                                  "locator": files[0]["locator"]}]}]}

        def execute(self, context, files, workspace, trace_path):
            (workspace / "report.json").write_text(self.output)
            return super().execute(context, files, workspace, trace_path)

    client.run_pending(runtime=NamingRuntime(output='{"amount": 42}'))
    result = client.execution_get(job["id"])
    if completes:
        assert result["status"] == "completed", result["error"]
        assert result["result"]["published"] is True
    else:
        assert result["error"]["code"] == "invalid_model_output"


def test_only_the_current_request_and_declarations_allow_file_names(client, tmp_path):
    report, attached = tmp_path / "report.json", tmp_path / "task-input.txt"
    report.write_text("{}")
    attached.write_bytes(b"\xff report.json")
    earlier = client.material_create(manifest={"files": [
        {"path": str(report), "role": "artifact", "verify_json_as": "report.json"}]})
    current = client.material_create(manifest={"files": [{"path": str(attached), "role": "input"}]})
    task = {"instruction": "Write the answer", "input_locators": [current["files"][0]["locator"]]}
    replay = {"instruction": "Write the answer", "replay_current_case": True}
    source = client.execution_create(material_ids=[earlier["id"]], policy=policy(test_task=replay))
    separate = client.execution_create(material_ids=[earlier["id"]], policy=policy())
    execution = client.execution_create(material_ids=[current["id"]], policy=policy(test_task=task))
    engine = Engine(client, None, "worker", 1, execution["id"])
    assert engine.learning_literals(execution, source["id"]).found_in(["Save report.json"])
    assert engine.learning_literals(separate).found_in(["Save report.json"])
    assert not engine.learning_literals(source).found_in(["Save report.json"])


def test_trial_budget_prioritizes_independent_failures_and_skips_unbeatable_base():
    from cosens.rsi.experience import trial_indices
    plan = dict(patterns=[dict(id=k, kind=kind+"_pattern") for k, kind in
                          [("a", "success"), ("b", "failure"), ("c", "failure")]],
                rules=[dict(id=str(i), when="ready", do_not_apply_when="archived", instruction=str(i), source_pattern_ids=ids)
                       for i, ids in enumerate([["a", "b"], ["a"], ["b"], ["c"]])])
    assert trial_indices(plan, "", None) == [2, 3]
    assert trial_indices(plan, "- When ready: 2 (Do not apply when: archived)", None) == [3, 1]
    assert trial_indices(plan, "", {"score": 1, "status": "passed"}) == []


@pytest.mark.parametrize("role,target,content", [
    ("artifact", "../escape", "{}"), ("artifact", "/root", "{}"), ("artifact", "a//b", "{}"),
    ("input", "report.json", "{}"), ("artifact", "report.json", '{"a":1,"a":2}'),
    ("artifact", "report.json", '{"number":NaN}'),
])
def test_bad_json_reference_is_rejected_at_submission(client, tmp_path, role, target, content):
    path = tmp_path / "ref.json"
    path.write_text(content)
    with pytest.raises(ValueError):
        client.material_create(manifest={"files": [
            {"role": role, "path": str(path), "verify_json_as": target},
        ]})


def test_json_verification_preserves_types_precision_and_snapshot_integrity(tmp_path):
    from cosens.rsi.materials import digest, json_checks
    def file(name, text):
        path = tmp_path / name
        path.write_text(text)
        return dict(snapshot=str(path), sha256=digest(path.read_bytes()), locator="test/" + name)
    reference = dict(file("verified", '{"a":1,"b":9007199254740993,"c":1.20}'), verify_json_as="out")
    assert not json_checks([reference], [])[0]["passed"]
    for token in ("true", "1.0", "1e0"):
        output = file("out", '{"a":'+token+',"b":9007199254740993,"c":1.2}')
        assert not json_checks([reference], [output])[0]["passed"]
    assert not json_checks([reference], [file("out", '{"a":1,"b":9007199254740992,"c":1.2}')])[0]["passed"]
    output = file("out", '{"a":1,"b":9007199254740993,"c":12e-1}')
    assert json_checks([reference], [output])[0]["passed"]
    (tmp_path / "verified").write_text("{}")
    with pytest.raises(ValueError, match="integrity"):
        json_checks([reference], [output])


@pytest.mark.parametrize("boundary", [None, "  ", "writing numbers"])
def test_exclusion_must_be_explicit_and_distinct(boundary):
    from pydantic import ValidationError
    from cosens.rsi.experience import Rule

    data = dict(id="r", when="writing numbers", instruction="Check", source_pattern_ids=["p"])
    if boundary is not None:
        data["do_not_apply_when"] = boundary
    with pytest.raises(ValidationError):
        Rule.model_validate(data)


def test_boundary_only_update_is_a_real_edit_and_ablation_removes_it(client, tmp_path, events):
    seen = []

    class Change(LearningRuntime):
        def generate(self, context, *args):
            output = super().generate(context, *args)
            output["instructions"] = context["base_recipe"]["instructions"]
            output["rules"][0]["do_not_apply_when"] = "amounts are estimates"
            return output

        def execute(self, context, *args):
            seen.append(context["recipe"]["instructions"])
            return super().execute(context, *args)

        def assess(self, *args):
            result = super().assess(*args)
            result["scores"][0]["score"] = .9
            return result

    base = learn(client, tmp_path, LearningRuntime())
    update = learn(client, tmp_path, Change(), base["recipe_version_id"])
    assert update["status"] == "completed", update["error"]
    assert len(seen) == 3
    assert "amounts are estimates" in seen[0] and "writing labels" not in seen[0]
    assert "writing labels" in seen[1]
    assert all(t not in seen[2] for t in ("writing labels", "amounts are estimates", "Check decimal notation"))
    row = events[-1]["pattern"]["attribution"][0]
    assert (row["when"], row["do_not_apply_when"], row["instruction"]) == (
        "writing numbers", "amounts are estimates", "Check decimal notation",
    )


@pytest.mark.parametrize("second, published", [((.95, .85), True), ((.85, .85), False), ((.8, .95), False)])
def test_model_only_promotion_needs_a_fresh_private_pair(client, tmp_path, events, second, published):
    base = learn(client, tmp_path, LearningRuntime())
    scores = iter([1, .85, *second])
    phases = []

    class Improve(LearningRuntime):
        def generate(self, *args):
            return dict(super().generate(*args), instructions="Write carefully.")

        def assess(self, *args):
            result = super().assess(*args)
            phases.append(args[0].get("confirmation", False))
            result["scores"][0]["score"] = next(scores)
            return result

    changed = learn(client, tmp_path, Improve(), base["recipe_version_id"])
    assert changed["status"] == "completed", changed["error"]
    assert changed["result"]["published"] is published
    assert len(changed["test_results"]) == 2
    assert phases == [False, False, True, True]
    confirmations = list(changed["confirmation_tests"].values())
    assert {t["version_id"]: t["score"] for t in confirmations} == {
        changed["recipe_version_id"]: second[0], base["recipe_version_id"]: second[1],
    }
    assert len({t["trace_path"] for t in confirmations + changed["test_results"]}) == 4
    assert {t["rubrics_version_id"] for t in confirmations} == {changed["rubrics_version_id"]}
    assert events[-1]["pattern"]["published"] is published
    active = client.recipe_get(base["recipe_id"])["active_version_id"]
    assert active == (changed if published else base)["recipe_version_id"]


@pytest.mark.parametrize("second, outcome, published", [
    ((1, .4), "harmful", True), ((.9, .9), "suspected_harmful", False),
])
def test_unconfirmed_model_regression_is_only_a_caution(client, tmp_path, events, second, outcome, published):
    scores = iter([.4, 1, *second])

    class Weak(TwoRuleRuntime):
        def assess(self, *args):
            result = super().assess(*args)
            result["scores"][0]["score"] = next(scores)
            return result

    result = learn(client, tmp_path, Weak())
    assert result["status"] == "completed", result["error"]
    assert result["result"]["published"] is published
    assert len(result["test_results"]) == (2 if published else 1)
    pattern = events[0]["pattern"]
    assert pattern["outcome"] == pattern["attribution"][0]["verdict"] == outcome
    assert pattern["note"]


def test_unconfirmed_preference_never_demotes_verified_pattern():
    from cosens.rsi.experience import events as feedback

    full = dict(version_id="a", status="failed", score=.5, checks=[], scores=[])
    trial = {**full, "version_id": "b", "status": "passed", "score": .9}
    plan = dict(patterns=[dict(id="p", kind="failure_pattern", situation="s", root_cause="c", action="a")],
                rules=[dict(id="r", when="a", do_not_apply_when="b", instruction="i", source_pattern_ids=["p"])],
                revisions={"p": 3}, verified=["p"])
    state = dict(execution_id="e", recipe_id="r", input_revision=1, round=1)
    assert feedback(state, plan, False, full, full, {"r": trial}, None) == []


def test_atomic_recipe_never_repeats_an_ablated_decision(client, tmp_path, events):
    seen = []

    class Echo(LearningRuntime):
        def generate(self, *args):
            return dict(super().generate(*args), description="Only for numbers. Always check decimal notation.",
                        instructions="Procedure: require decimals. Verify: all numbers must use decimals.")

        def execute(self, context, *args):
            seen.append(context["recipe"])
            return super().execute(context, *args)

    result = learn(client, tmp_path, Echo())
    assert result["result"]["published"]
    full, reduced = seen
    assert full["description"] == "writing numbers"
    assert full["instructions"].lower().count("decimal") == 1
    assert "decimal" not in str(reduced).lower() and "writing numbers" not in str(reduced)
    assert reduced["instructions"]


def test_older_rule_impacts_survive_new_inconclusive_evidence():
    from cosens.rsi.experience import recall
    old = dict(revision=1, published=False, outcome="suspected_harmful", attribution=[
        dict(rule_id="label", when="writing labels", do_not_apply_when="writing numbers",
             instruction="Use units", verdict="suspected_harmful", score=.5, comparison_score=.9),
    ])
    row = dict(experience_id="a", situation="Units", action="Check", pattern=dict(
        kind="failure_pattern", root_cause="Units", revision=2, recurrence_count=1,
        status="open", side_effect_notes=[], outcome="observed", published=False,
        history=[{**old, "source_ref": "private trajectory"}], attribution=[],
    ))
    store = type("Fake", (), {"search": lambda *args, **kwargs: [row]})()
    result, = recall(store, [{"description": "Check units"}])
    assert result["pattern"]["history"] == [old]
    assert result["pattern"]["outcome"] == "observed" and not result["pattern"]["published"]


def test_diagnosed_pair_is_removed_together_without_individual_blame(client, tmp_path, events):
    base = learn(client, tmp_path, LearningRuntime())
    seen, diagnoses = [], []

    class Regress(LearningRuntime):
        def generate(self, *args):
            data = super().generate(*args)
            data["rules"] = [dict(data["rules"][0], id=f"r{i}", when=f"trigger {i}", instruction=f"step {i}")
                             for i in range(4)]
            return data

        def diagnose(self, context, trace_path):
            diagnoses.append(context)
            return dict(drop_rule_ids=["r3", "r1"], reason="Together these introduce rounding.")

        def execute(self, context, *args):
            seen.append(context["recipe"])
            return super().execute(context, *args)

        def assess(self, *args):
            result = super().assess(*args)
            text = seen[-1]["instructions"]
            result["scores"][0]["score"] = .85 if "decimal" in text else .4 if "step 1" in text or "step 3" in text else 1
            return result

    result = learn(client, tmp_path, Regress(), base["recipe_version_id"])
    assert result["status"] == "completed", result["error"]
    assert len(diagnoses) == 1
    assert diagnoses[0]["candidate"]["score"] == .4 and diagnoses[0]["incumbent"]["score"] == .85
    assert "trace_path" not in str(diagnoses)
    assert result["result"]["published"]
    assert len(result["rule_trials"]) == 1 and len(result["confirmation_tests"]) == 2
    assert seen[2] == seen[3]
    assert "trigger 1" not in str(seen[2]) and "trigger 3" not in str(seen[2])
    assert seen[2]["description"] == "trigger 0; trigger 2"
    assert all(r["verdict"] == "inconclusive" for r in events[-1]["pattern"]["attribution"])


def test_regression_subsets_are_bounded_deduplicated_and_core_first():
    from cosens.rsi.experience import candidate_subsets
    plan = dict(patterns=[dict(id="p", kind="failure_pattern"), dict(id="q", kind="success_pattern")],
                rules=[dict(id=f"r{i}", when="on", instruction=str(i), do_not_apply_when="off",
                            source_pattern_ids=["p" if i < 2 else "q"]) for i in range(4)])
    base = dict(status="passed", score=.85, checks=[], scores=[])
    full = dict(status="failed", score=.4, checks=[], scores=[])
    assert candidate_subsets(plan, "", full, base, ["r2", "r3"]) == [(2, 3), (0,), (1,), (2,)]
    assert candidate_subsets(plan, "", full, base, ["r1", "r3"]) == [(1, 3), (2, 3), (0,), (1,)]


@pytest.mark.parametrize("revisions", [[4], [3, 3], [2, 3]])
def test_rule_impacts_must_precede_current_revision_in_descending_order(revisions):
    from pydantic import ValidationError
    from cosens.rsi.experience import PatternState

    with pytest.raises(ValidationError):
        PatternState.model_validate(dict(
            kind="failure_pattern", root_cause="Units", revision=4, recurrence_count=1, status="open",
            side_effect_notes=[], history=[dict(
                revision=revision, outcome="observed", attribution=[dict(rule_id="r", verdict="neutral")],
            ) for revision in revisions],
        ))


def test_removing_only_rule_is_evidence_not_an_empty_release(client, tmp_path, events):
    class BadRule(LearningRuntime):
        def execute(self, context, *args):
            self.output = "42.0" if "Check decimal" in context["recipe"]["instructions"] else "42"
            return super().execute(context, *args)

    result = learn(client, tmp_path, BadRule())
    assert result["result"]["learning_decision"] == "keep"
    assert not result["result"]["published"] and len(result["test_results"]) == 1
    assert events[0]["pattern"]["outcome"] == "harmful"


@pytest.mark.parametrize("same", [True, False])
def test_local_alias_of_a_unique_recalled_pattern_retains_attribution(client, tmp_path, events, monkeypatch, same):
    original = MemoryExperiences.search

    def search(self, *args, **kwargs):
        data = original(self, *args, **kwargs)
        for item in data:
            if item["experience_id"] == "exp_format":
                item.update(situation="Numeric output", action="Check decimal notation")
                item["pattern"]["root_cause"] = "Inconsistent serialization" if same else "Another cause"
        return data

    class Renamed(LearningRuntime):
        def generate(self, *args):
            content = super().generate(*args)
            content["patterns"][0]["id"] = "new-label"
            content["rules"][0]["source_pattern_ids"] = ["new-label"]
            return content

    monkeypatch.setattr(MemoryExperiences, "search", search)
    result = learn(client, tmp_path, Renamed())
    assert result["status"] == "completed", result["error"]
    assert (events[0]["experience_id"] == "exp_format") is same
    assert events[0]["pattern"]["expected_revision"] == (3 if same else 0)
    assert events[0]["pattern"]["attribution"][0]["rule_id"] == "format"
