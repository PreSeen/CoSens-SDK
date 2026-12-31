import hashlib
import json
from contextlib import nullcontext
from email.message import Message
from io import BytesIO
from types import SimpleNamespace
from urllib.error import HTTPError

import pytest
from pydantic import ValidationError

from cosens.rsi import chat_completions as chat, runtime
from cosens.rsi.api_mode import model_route
from cosens.rsi.models import ModelConfig, ModelOutputError

CUSTOM = "https://provider.example/v1"
OPENAI = "https://api.openai.com/v1"


@pytest.mark.parametrize("url,mode,expected,auto", [
    (OPENAI, "auto", "responses", True),
    ("https://api.openai.com.example/v1", "auto", "chat_completions", True),
    (CUSTOM, "responses", "responses", False),
    (OPENAI, "chat_completions", "chat_completions", False),
    (CUSTOM + "/responses/", "auto", "responses", False),
    (OPENAI + "/chat/completions", "auto", "chat_completions", False),
])
def test_route(url, mode, expected, auto):
    assert model_route(url, mode) == (url.rstrip("/"), expected, auto)
    assert model_route("https://api.openai.com/")[0] == OPENAI
    with pytest.raises(ValidationError):
        ModelConfig(model="x", base_url=CUSTOM + "/responses", api_mode="chat_completions")


def stream(*events):
    response = BytesIO(b"".join(b"data: " + json.dumps(e).encode() + b"\n\n" for e in events))
    response.headers = Message()
    response.headers["Content-Type"] = "text/event-stream"
    return response


def test_negotiation_and_stateless_tool_continuation(tmp_path, monkeypatch):
    requests = []
    source = tmp_path / "source"
    source.write_bytes(b"hello")
    locator = "material_" + "a" * 32 + "/context"
    files = [dict(path=str(source), snapshot=str(source), locator=locator, role="context",
                  description="context", size=5, sha256=hashlib.sha256(b"hello").hexdigest())]
    reasoning = dict(type="reasoning", id="rs_test", encrypted_content="hidden-fixture", summary=[])

    def send(req, timeout):
        requests.append((req.full_url, json.loads(req.data)))
        if len(requests) == 1:
            raise HTTPError(req.full_url, 400, "", {}, BytesIO(b'{"error":{"code":"unsupported_endpoint"}}'))
        read = len(requests) == 2
        call = dict(type="function_call", name="read_evidence" if read else "FeedbackExtraction",
                    arguments=json.dumps({"locator": locator} if read else {"items": []}),
                    call_id="read" if read else "submit")
        return stream({"type": "response.created"}, {"type": "response.completed",
                      "response": {"status": "completed", "output": [reasoning, call]}})

    monkeypatch.setattr(chat, "build_opener", lambda *_: SimpleNamespace(open=send))
    monkeypatch.setattr(runtime, "model_headers", lambda _: {})
    model = ModelConfig(model="custom-alias", base_url=CUSTOM, max_tokens=87)
    agent = runtime.ChatRuntime(SimpleNamespace(config=SimpleNamespace(model=model, recursion_limit=5)),
                                "owner", lambda: None)
    agent.model_slot = nullcontext
    pins = []
    agent.pin_protocol = pins.append
    trace = tmp_path / "trace.json"
    assert agent.extract_feedback(files, trace) == {"items": []}
    assert pins == ["responses"] and model.api_mode == "responses"
    assert [url for url, _ in requests] == [CUSTOM + "/chat/completions"] + [CUSTOM + "/responses"] * 2
    body = requests[-1][1]
    assert body["max_output_tokens"] == 87 and "max_tokens" not in body
    assert body["store"] is False and body["include"] == ["reasoning.encrypted_content"]
    assert body["tools"][0]["name"] == "read_evidence"
    assert body["input"][-3] == reasoning
    assert body["input"][-1]["type"] == "function_call_output"
    assert body["input"][-1]["call_id"] == "read"
    assert "hidden-fixture" not in trace.read_text()


@pytest.mark.parametrize("status,mode,param,count", [
    (400, "auto", "reasoning_effort", 1), (400, "responses", "tools", 1),
    (400, "auto", "tools", 2), (401, "auto", "tools", 1), (403, "auto", "tools", 1),
    (429, "auto", "tools", 1), (503, "auto", "tools", 1),
])
def test_protocol_switch_limit(monkeypatch, status, mode, param, count):
    urls = []

    def send(req, timeout):
        urls.append(req.full_url)
        body = json.dumps({"error": {"code": "unsupported_parameter", "param": param}})
        raise HTTPError(req.full_url, status, "", {}, BytesIO(body.encode()))

    monkeypatch.setattr(chat, "build_opener", lambda *_: SimpleNamespace(open=send))
    with pytest.raises(chat.ModelStatusError):
        chat.request_completion(ModelConfig(model="alias", base_url=OPENAI, api_mode=mode), {}, [], [])
    assert urls == [OPENAI + "/responses", OPENAI + "/chat/completions"][:count]


def test_truncated_responses_stream_is_not_a_success(monkeypatch):
    monkeypatch.setattr(chat, "build_opener", lambda *_: SimpleNamespace(
        open=lambda *args, **kw: stream({"type": "response.created"})))
    with pytest.raises(ModelOutputError):
        chat.request_completion(ModelConfig(model="alias", base_url=OPENAI), {}, [], [])
