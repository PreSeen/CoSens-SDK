"""Only real, non-omitted tool pages in a successful feedback call receive metadata."""

import hashlib
import json
from contextlib import contextmanager, nullcontext
from types import SimpleNamespace

import pytest

from cosens.rsi import runtime
from cosens.rsi.chat_completions import Assistant


@pytest.mark.parametrize(
    "broken_receipt", [False, True], ids=["real-range", "measurement-unavailable"]
)
@pytest.mark.parametrize("completion_failure", [None, "trace", "slot"])
def test_feedback_receipts_exclude_omitted_pages_and_rejected_submissions(
    tmp_path, monkeypatch, broken_receipt, completion_failure
):
    material = "material_" + "a" * 32
    files = []
    for index in range(3):
        path = tmp_path / f"{index}.txt"
        text = str(index) * (runtime.EVIDENCE_PAGE_CHARS + 1)
        path.write_text(text)
        files.append(
            {
                "path": str(path),
                "snapshot": str(path),
                "locator": f"{material}/{index}",
                "role": "context",
                "description": "Synthetic file",
                "sha256": hashlib.sha256(text.encode()).hexdigest(),
                "size": len(text),
            }
        )
    items = [
        {
            "kind": "requirement",
            "rule": "Keep synthetic totals.",
            "evidence_refs": [
                {"material_id": material, "locator": files[-1]["locator"]}
            ],
        }
    ]
    turn = 0

    def replay(settings, headers, messages, tools):
        nonlocal turn
        turn += 1
        if turn <= 2:
            calls = [
                (
                    "read_evidence",
                    json.dumps({"locator": f["locator"], "offset": 2, "limit": 4}),
                )
                for f in (files if turn == 1 else files[-1:])
            ]
        elif turn == 3:
            pages = [json.loads(m["content"]) for m in messages if m["role"] == "tool"]
            assert pages[0]["text_omitted"] and "text" not in pages[0]
            assert [p["text"] for p in pages[1:3]] == ["1111", "2222"]
            assert pages[3]["text_omitted"] and "text" not in pages[3]
            calls = [("FeedbackExtraction", "[]")]
        else:
            calls = [("FeedbackExtraction", json.dumps({"items": items}))]
        return Assistant.model_validate(
            {
                "role": "assistant",
                "tool_calls": [
                    {
                        "id": f"call-{i}",
                        "type": "function",
                        "function": {"name": name, "arguments": arg},
                    }
                    for i, (name, arg) in enumerate(calls)
                ],
            }
        )

    monkeypatch.setattr(runtime, "request_completion", replay)
    monkeypatch.setattr(runtime, "model_headers", lambda _: {})
    client = SimpleNamespace(
        config=SimpleNamespace(
            model=SimpleNamespace(model="synthetic", api_key_env="unused"),
            recursion_limit=5,
        )
    )
    chat = runtime.ChatRuntime(client, "synthetic-owner", lambda: None)
    chat.model_slot = nullcontext
    if broken_receipt:

        def unreadable(page):
            raise RuntimeError("synthetic measurement failure")

        monkeypatch.setattr(runtime, "_page_receipt", unreadable)
    trace = tmp_path / "normal-sdk-trace.json"
    if completion_failure == "trace":
        def fail_trace(path, body):
            assert path == trace
            raise OSError("synthetic completion failure")

        monkeypatch.setattr(runtime, "atomic_json", fail_trace)
    elif completion_failure == "slot":
        @contextmanager
        def fail_release():
            yield
            raise OSError("synthetic completion failure")

        chat.model_slot = fail_release

    with runtime.capture_feedback_read_receipts() as completed:
        if completion_failure:
            with pytest.raises(OSError, match="synthetic completion failure"):
                chat.extract_feedback(files, trace)
            assert turn == 4
            assert completed == []
            return
        assert chat.extract_feedback(files, tmp_path / "normal-sdk-trace.json") == {
            "items": items
        }
    assert turn == 4
    if broken_receipt:
        assert completed == []
        return
    assert len(completed) == 1
    assert completed[0]["spans"] == [
        {
            "locator": f["locator"],
            "sha256": f["sha256"],
            "start": 2,
            "end": 6,
            "total_chars": f["size"],
            "digest": hashlib.sha256((str(i) * 4).encode()).hexdigest(),
        }
        for i, f in enumerate(files)
        if i > 0
    ]
    assert (
        completed[0]["output"]
        == hashlib.sha256(
            json.dumps(
                items, ensure_ascii=False, sort_keys=True, separators=(",", ":")
            ).encode()
        ).hexdigest()
    )
