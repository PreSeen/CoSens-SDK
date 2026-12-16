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
            assert body == {"wiki": True, "limit": 8, "query": "Output 42"}
            return httpx.Response(200, json={"items": [
                {"experience_id": key, "situation": "Text output", "action": "Check format",
                 "wiki": {"revision": 3, "kind": "failure_pattern", "status": status,
                          "root_cause": "Formatting", "recurrence_count": 2, "side_effect_notes": []}}
                for key, status in [("exp_old", "addressed"), ("exp_format", "persistent")]
            ]})
        assert request.url.path == "/api/memory/experiences/upsert"
        writes.append(body)
        return httpx.Response(200, json={
            "experience_id": body["experience_id"], "revision": body["wiki"]["expected_revision"] + 1,
        })

    monkeypatch.setenv("COSENS_API_KEY", "fixture-key")
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(respond)))
    return writes


class WikiRuntime(FileRuntime):
    def generate(self, context, files, trace_path):
        assert context["experience_wiki"]["recalled"][0]["experience_id"] == "exp_format"
        content = super().generate(context, files, trace_path)
        return dict(content, no_action=False, patterns=[{
            "id": "exp_format", "kind": "failure_pattern", "situation": "Numeric output",
            "root_cause": "Inconsistent serialization", "action": "Check decimal notation",
            "evidence_locators": [files[0]["locator"]],
        }], rules=[{"id": "format", "when": "writing numbers",
                   "instruction": "Check decimal notation", "source_pattern_ids": ["exp_format"]}])

    def execute(self, context, files, workspace, trace_path):
        assert "exp_format" not in json.dumps(context)
        assert "experience_wiki" not in context
        assert set(context["recipe"]) == {"name", "description", "instructions"}
        return super().execute(context, files, workspace, trace_path)


def learn(client, tmp_path, runtime, base=None):
    execution = client.execution_create(
        material_ids=[material(client, tmp_path)["id"]], policy=policy(experience_mode="wiki"),
        base_recipe_version_id=base,
    )
    client.run_pending(runtime=runtime)
    return client.execution_get(execution["id"])


def test_paired_replay_rejects_ties_and_keeps_active_version(client, tmp_path, events):
    first = learn(client, tmp_path, WikiRuntime())
    assert first["status"] == "completed", first["error"]
    assert first["result"]["published"]
    assert first["result"]["wiki_decision"] == "promote"
    assert events[0]["wiki"]["expected_revision"] == 3
    assert events[0]["wiki"]["outcome"] == "accepted"
    version = first["recipe_version_id"]
    second = learn(client, tmp_path, WikiRuntime(), version)
    assert second["status"] == "completed", second["error"]
    assert not second["result"]["published"]
    assert second["result"]["wiki_decision"] == "keep"
    assert [t["score"] for t in second["test_results"]] == [1, 1, 1]
    assert len({t["rubrics_version_id"] for t in second["test_results"]}) == 1
    assert client.recipe_get(first["recipe_id"])["active_version_id"] == version
    assert events[-1]["wiki"]["outcome"] == "rejected"
    assert "Check decimal notation" in events[-1]["wiki"]["note"]
    assert "exp_old" not in str(second["test_results"])


def test_ablation_only_changes_the_rule(client, tmp_path, events):
    class FormattingRegression(WikiRuntime):
        def execute(self, context, *args):
            self.output = "42.0" if "Check decimal" in context["recipe"]["instructions"] else "42"
            return super().execute(context, *args)

    result = learn(client, tmp_path, FormattingRegression())
    assert result["status"] == "completed", result["error"]
    full, reduced = result["test_results"]
    assert [full["status"], reduced["status"]] == ["failed", "passed"]
    assert result["recipe_version_id"] == reduced["version_id"]
    assert result["result"]["published"]
    assert events[0]["wiki"]["outcome"] == "harmful"
    assert events[0]["wiki"]["note"]


def test_no_action_reuses_base(client, tmp_path, events):
    class Same(WikiRuntime):
        def generate(self, *args):
            return dict(super().generate(*args), no_action=True, rules=[])

    first = learn(client, tmp_path, WikiRuntime())
    second = learn(client, tmp_path, Same(), first["recipe_version_id"])
    assert second["status"] == "completed", second["error"]
    assert second["recipe_version_id"] == first["recipe_version_id"]
    assert not second["result"]["published"]
    assert second["result"]["wiki_decision"] == "no_action"
    assert not second["test_results"]
    assert len(events) == 1


def test_unverified_required_score_does_not_publish_or_write(client, tmp_path, events):
    class Partial(WikiRuntime):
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
    class BadReference(WikiRuntime):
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


def test_public_create_pins_memory_region_and_conflicts_on_mode(tmp_path):
    from cosens.rsi import Conflict, RSIClient as PublicClient

    context = tmp_path / "context.txt"
    context.write_text("Write an answer")
    local = PublicClient(data_dir=tmp_path / "db", region="CN", config={"auto_start": False},
                         model_id="test", api_key="fixture", base_url="https://model.example")
    request = dict(evidence={"context_path": str(context), "files": []}, idempotency_key="case")
    public = local.execution_create(**request, experience_mode="wiki")
    assert public["experience_mode"] == "wiki"
    assert local._queue.execution_get(public["id"])["memory_region"] == "CN"
    with pytest.raises(Conflict):
        local.execution_create(**request)


def test_memory_conflict_does_not_activate_candidate(client, tmp_path, events, monkeypatch):
    from cosens import MemoryError as MemoryRequestError

    def conflict(self, payload):
        raise MemoryRequestError("sensitive upstream message", status=409)

    monkeypatch.setattr(MemoryExperiences, "upsert", conflict)
    result = learn(client, tmp_path, WikiRuntime())
    assert result["status"] == "failed"
    assert result["error"]["code"] == "memory_conflict"
    assert "sensitive" not in str(result["error"])
    assert client.store.get(result["recipe_id"], "recipe")["active_version_id"] is None


def test_stale_incumbent_blocks_writes_and_publication(client, tmp_path, events):
    class ConcurrentChange(WikiRuntime):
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
