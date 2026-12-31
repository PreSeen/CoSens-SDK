import hashlib
import json
from contextlib import nullcontext
from email.message import Message
from io import BytesIO
from types import SimpleNamespace
from urllib.error import HTTPError

import pytest

from cosens.rsi import chat_completions as chat, runtime
from cosens.rsi.models import ModelConfig, ModelOutputError

CUSTOM = "https://provider.example/v1"
OPENAI = "https://api.openai.com/v1"


def stream(*events):
    response = BytesIO(b"".join(b"data: " + json.dumps(e).encode() + b"\n\n" for e in events))
    response.headers = Message()
    response.headers["Content-Type"] = "text/event-stream"
    return response


def test_gpt_63_stateless_tool_continuation(tmp_path, monkeypatch):
    requests = []
    source = tmp_path / "source"
    source.write_bytes(b"hello")
    locator = "material_" + "a" * 32 + "/context"
    files = [dict(path=str(source), snapshot=str(source), locator=locator, role="context",
                  description="context", size=5, sha256=hashlib.sha256(b"hello").hexdigest())]
    reasoning = dict(type="reasoning", id="rs_test", encrypted_content="hidden-fixture", summary=[])

    def send(req, timeout):
        requests.append((req.full_url, json.loads(req.data)))
        read = len(requests) == 1
        call = dict(type="function_call", name="read_evidence" if read else "FeedbackExtraction",
                    arguments=json.dumps({"locator": locator} if read else {"items": []}),
                    call_id="read" if read else "submit")
        return stream({"type": "response.created"}, {"type": "response.completed",
                      "response": {"status": "completed", "output": [reasoning, call]}})

    monkeypatch.setattr(chat, "build_opener", lambda *_: SimpleNamespace(open=send))
    monkeypatch.setattr(runtime, "model_headers", lambda _: {})
    model = ModelConfig(model="gpt-6.3-astra", base_url=CUSTOM, max_tokens=87)
    agent = runtime.ChatRuntime(SimpleNamespace(config=SimpleNamespace(model=model, recursion_limit=5)),
                                "owner", lambda: None)
    agent.model_slot = nullcontext
    trace = tmp_path / "trace.json"
    assert agent.extract_feedback(files, trace) == {"items": []}
    assert [url for url, _ in requests] == [CUSTOM + "/responses"] * 2
    body = requests[-1][1]
    assert body["max_output_tokens"] == 87 and "max_tokens" not in body
    assert body["store"] is False and body["include"] == ["reasoning.encrypted_content"]
    assert body["tools"][0]["name"] == "read_evidence"
    assert body["input"][-3] == reasoning
    assert body["input"][-1]["type"] == "function_call_output"
    assert body["input"][-1]["call_id"] == "read"
    assert "hidden-fixture" not in trace.read_text()


@pytest.mark.parametrize("model,base_url,expected", [
    ("gpt-6.2-sol", CUSTOM, "/responses"),
    ("gpt-6.2-astra", CUSTOM, "/responses"),
    ("gpt-6.3", None, "/responses"),
    ("gpt-6.3-sol", CUSTOM, "/responses"),
    ("gpt-6.3-astra", CUSTOM, "/responses"),
    ("org/openai:GPT-6.3-Astra-2026-12-31", CUSTOM, "/responses"),
    ("gpt-6.3-2026-12-31", CUSTOM, "/responses"),
    ("alias", CUSTOM + "/responses/", "/responses"),
    ("gpt-6.3", CUSTOM + "/chat/completions", "/chat/completions"),
    ("gpt-6.2", CUSTOM, "/chat/completions"),
    ("gpt-6.30", CUSTOM, "/chat/completions"),
    ("gpt-6.3-unknown", CUSTOM, "/chat/completions"),
    ("other-gpt-6.3", CUSTOM, "/chat/completions"),
    ("deepseek-flash", CUSTOM, "/chat/completions"),
])
def test_route_is_chosen_before_sending_and_never_retried(monkeypatch, model, base_url, expected):
    urls = []

    def send(req, timeout):
        urls.append(req.full_url)
        raise HTTPError(req.full_url, 400, "", {}, BytesIO(b'{"error":{"code":"unsupported_endpoint"}}'))

    monkeypatch.setattr(chat, "build_opener", lambda *_: SimpleNamespace(open=send))
    with pytest.raises(chat.ModelStatusError):
        chat.request_completion(ModelConfig(model=model, base_url=base_url), {}, [], [])
    assert urls == [(CUSTOM if base_url else OPENAI) + expected]


def test_responses_json_assessment(monkeypatch):
    def send(req, timeout):
        body = json.loads(req.data)
        assert body["tool_choice"] == "required"
        assert body["tools"] == [{"type": "function", "name": "Assessment", "strict": False}]
        assert "max_output_tokens" not in body
        response = BytesIO(json.dumps({"status": "completed", "output": [
            {"type": "function_call", "call_id": "final", "name": "Assessment", "arguments": "{}"}
        ]}).encode())
        response.headers = Message()
        response.headers["Content-Type"] = "application/json; charset=utf-8"
        return response

    monkeypatch.setattr(chat, "build_opener", lambda *_: SimpleNamespace(open=send))
    reply = chat.request_completion(ModelConfig(model="gpt-6.3"), {}, [],
                                    [{"type": "function", "function": {"name": "Assessment"}}])
    assert reply.tool_calls[0].id == "final"


def test_truncated_responses_stream_is_not_a_success(monkeypatch):
    monkeypatch.setattr(chat, "build_opener", lambda *_: SimpleNamespace(
        open=lambda *args, **kw: stream({"type": "response.created"})))
    with pytest.raises(ModelOutputError):
        chat.request_completion(ModelConfig(model="gpt-6.3", base_url=OPENAI), {}, [], [])
