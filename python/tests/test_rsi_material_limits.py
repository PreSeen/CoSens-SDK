from pathlib import Path

import pytest

from cosens.rsi import MaterialError, RSIClient
from cosens.rsi.models import LocalConfig

MIB = 1024 * 1024


def local(root, **settings):
    return RSIClient(data_dir=root, model_id="test", api_key="fixture",
                     base_url="http://127.0.0.1:1/v1", config={"auto_start": False, **settings})


def test_default_limits_and_issue_details(tmp_path):
    pic = tmp_path / "image.png"
    with pic.open("wb") as image:
        image.truncate(20 * MIB + 1)
    ctx = tmp_path / "context.json"
    ctx.write_text("{}")
    evidence = {"context_path": str(ctx), "files": [{"path": str(pic), "role": "input"}] * 2}
    client = local(tmp_path / "db")
    report = client.preflight_materials(evidence)
    assert report["context_bytes"] == 2
    assert len(report["issues"]) == 3
    assert report["issues"][0]["name"] == "image.png"
    assert report["issues"][-1]["reason"] == "bundle_too_large"
    with pytest.raises(MaterialError) as exc:
        client.execution_create(evidence=evidence, idempotency_key="reject")
    assert exc.value.issues == report["issues"]
    assert not client.task_list()
    assert not (tmp_path / "db/materials").exists()


@pytest.mark.parametrize("role", ["input", "artifact"])
def test_fixed_local_file_limit(tmp_path, role):
    client = local(tmp_path / "db")
    path = tmp_path / "data.bin"
    ctx = tmp_path / "context.json"
    ctx.write_text("{}")
    evidence = {"context_path": str(ctx), "files": [{"path": str(path), "role": role}]}
    with path.open("wb") as file:
        file.truncate(20 * MIB)
    assert client.preflight_materials(evidence)["issues"] == []
    run = client.execution_create(evidence=evidence, idempotency_key="boundary")
    assert run["status"] == "queued"
    with path.open("ab") as file:
        file.write(b"x")
    issues = client.preflight_materials(evidence)["issues"]
    assert issues == [{"reason": "file_too_large", "index": 1, "name": path.name,
                       "role": role, "actual": 20 * MIB + 1, "limit": 20 * MIB}]
    with pytest.raises(MaterialError) as exc:
        client.execution_append_evidence(run["id"], evidence=evidence)
    assert exc.value.issues == issues


def test_host_limit_does_not_expand_script_or_reference_limits(tmp_path):
    ctx = tmp_path / "context.json"
    ctx.write_text("{}")
    pic = tmp_path / "image.png"
    pic.write_bytes(b"y" * (5 * MIB))
    client = local(tmp_path / "db")
    for role in ("recipe", "reference", "feedback"):
        result = client.preflight_materials({"files": [{"path": str(pic), "role": role}]})
        assert result["issues"][0]["limit"] == 4 * MIB
    evidence = {"context_path": str(ctx), "files": [{"path": str(pic), "role": "artifact"}]}
    created = client.execution_create(evidence=evidence, idempotency_key="accept")
    assert created["status"] == "queued"
    saved = client._queue.execution_get(created["id"])
    assert "max_input_file_bytes" not in saved["runtime_config"]
    legacy = {**saved["runtime_config"], "max_input_file_bytes": 4 * MIB}
    assert LocalConfig.model_validate(legacy).model_dump() == saved["runtime_config"]
    assert saved["runtime_config"]["max_file_bytes"] == 4 * MIB
    pic.write_text("changed")
    assert client.execution_create(evidence=evidence, idempotency_key="accept")["id"] == created["id"]
    material = client._queue.material_get(saved["material_ids"][0])
    assert Path(material["files"][1]["snapshot"]).stat().st_size == 5 * MIB
    assert len(client.task_list()) == 1


def test_byte_limits_text_and_final_count(tmp_path):
    ctx = tmp_path / "context.json"
    ctx.write_text("{}")
    client = local(tmp_path / "db")
    text = client.preflight_materials({"input_text": "汉" * 1_400_000})
    assert text["issues"][0]["actual"] == 4_200_000
    evidence = {"context_path": str(ctx), "files": [{"path": str(ctx), "role": "input"}] * 1000}
    assert client.preflight_materials(evidence)["attachment_count"] == 1000
    with pytest.raises(MaterialError) as exc:
        client.execution_create(evidence=evidence, recipe_reference={"path": str(ctx)}, idempotency_key="count")
    assert exc.value.issues[0]["reason"] == "too_many_files"
    with pytest.raises(ValueError):
        local(tmp_path / "invalid", max_input_file_bytes=20 * MIB)


def test_changed_snapshot_and_short_write_cleanup(tmp_path, monkeypatch):
    import errno
    from cosens.rsi import materials

    client = local(tmp_path / "db")
    ctx = tmp_path / "ctx"
    ctx.write_text("context")
    evidence = {"context_path": str(ctx), "files": []}
    copy = materials._copy_checked

    def mutate(source, target, expected):
        source.write_text("replaced before snapshot")
        return copy(source, target, expected)

    def disk_full(source, target, expected):
        target.write_bytes(b"partial")
        raise OSError(errno.ENOSPC, "out of space")

    for hook, reason in [(mutate, "file_changed"), (disk_full, "storage_full")]:
        monkeypatch.setattr(materials, "_copy_checked", hook)
        with pytest.raises(MaterialError) as caught:
            client.execution_create(evidence=evidence, idempotency_key="retry")
        assert caught.value.issues[0]["reason"] == reason
        assert not list((tmp_path / "db/materials").iterdir())
        assert not client.task_list()
    monkeypatch.setattr(materials, "_copy_checked", copy)
    assert client.execution_create(evidence=evidence, idempotency_key="retry")["status"] == "queued"


def test_preflight_and_streaming_snapshot_with_verified_json(tmp_path):
    client = local(tmp_path / "db")
    context = tmp_path / "task.txt"
    context.write_text("Reconcile")
    path = tmp_path / "confirmed.json"
    path.write_bytes(b" " * (5 * MIB) + b'{"paid":true}')
    ref = {"path": str(path), "role": "artifact", "verify_json_as": "report.json"}
    evidence = {"context_path": str(context), "files": [ref], "episode_uuids": ["episode-a"]}
    report = client.preflight_materials(evidence)
    assert report["issues"] == [] and report["attachment_bytes"] == path.stat().st_size
    with pytest.raises(ValueError, match="duplicate verify_json_as"):
        client.preflight_materials({**evidence, "files": [ref, ref]})
    job = client.execution_create(evidence=evidence, idempotency_key="stream")
    artifact, = [f for f in client._queue.execution_evidence(client._queue.execution_get(job["id"])) if f["role"] == "artifact"]
    assert artifact["verify_json_as"] == "report.json"
    assert Path(artifact["snapshot"]).read_bytes() == path.read_bytes()
    path.write_text("invalid")
    with pytest.raises(ValueError, match="valid UTF-8 JSON"):
        client.execution_create(evidence=evidence, idempotency_key="invalid")
