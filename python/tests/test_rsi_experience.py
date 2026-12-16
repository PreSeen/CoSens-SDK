"""Real graph, deterministic executor and mocked Memory HTTP boundary."""

import json
from functools import partial

import httpx
import pytest

from cosens.rsi._queue_client import RSIClient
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
        assert request.url.path == "/api/memory/experiences/upsert"
        writes.append(body)
        return httpx.Response(200, json={
            "experience_id": body["experience_id"], "revision": body["pattern"]["expected_revision"] + 1,
        })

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
        }], rules=[{"id": "format", "when": "writing numbers",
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


def test_paired_replay_rejects_ties_and_keeps_active_version(client, tmp_path, events):
    first = learn(client, tmp_path, LearningRuntime())
    assert first["status"] == "completed", first["error"]
    assert first["result"]["published"]
    assert first["result"]["learning_decision"] == "promote"
    assert events[0]["pattern"]["expected_revision"] == 3
    assert events[0]["pattern"]["outcome"] == "accepted"
    assert events[0]["pattern"]["recipe_id"] == first["recipe_id"]
    assert events[0]["pattern"]["recipe_version_id"] == first["recipe_version_id"]
    assert "episode_uuids" not in events[0]["pattern"]
    version = first["recipe_version_id"]
    second = learn(client, tmp_path, LearningRuntime(), version)
    assert second["status"] == "completed", second["error"]
    assert not second["result"]["published"]
    assert second["result"]["learning_decision"] == "keep"
    assert [t["score"] for t in second["test_results"]] == [1, 1, 1]
    assert len({t["rubrics_version_id"] for t in second["test_results"]}) == 1
    assert client.recipe_get(first["recipe_id"])["active_version_id"] == version
    assert events[-1]["pattern"]["outcome"] == "rejected"
    assert "Check decimal notation" in events[-1]["pattern"]["note"]
    assert "exp_old" not in str(second["test_results"])


def test_ablation_only_changes_the_rule(client, tmp_path, events):
    class FormattingRegression(LearningRuntime):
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
    monkeypatch.setenv("COSENS_API_KEY", "fixture")
    assert MemoryExperiences("CN").options["base_url"] == "https://friday-rsi-cn.stardust-ai.com/api/memory"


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

    def conflict(self, payload):
        raise MemoryRequestError("sensitive upstream message", status=409)

    monkeypatch.setattr(MemoryExperiences, "upsert", conflict)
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


@pytest.mark.parametrize("private", ["Private recalled detail", "Private customer", "ep-prior", "ent-prior", "exp-related"])
def test_recalled_context_cannot_be_copied_into_recipe(client, tmp_path, events, private):
    class Leaking(LearningRuntime):
        def generate(self, *args):
            return dict(super().generate(*args), instructions=f"Use {private}")

    result = learn(client, tmp_path, Leaking())
    assert result["status"] == "failed"
    assert not result["test_results"] and not events
