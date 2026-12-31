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
from cosens.rsi.models import LocalConfig, ModelConfig, ModelOutputError
from cosens.rsi.client import LocalOptions

CUSTOM = "https://provider.example/v1"
OPENAI = "https://api.openai.com/v1"


@pytest.mark.parametrize("url,mode,expected", [
    (OPENAI, None, "chat_completions"),
    (CUSTOM, None, "chat_completions"),
    (CUSTOM, "responses", "responses"),
    (OPENAI, "chat_completions", "chat_completions"),
    (CUSTOM + "/responses/", None, "responses"),
    (OPENAI + "/chat/completions", None, "chat_completions"),
])
def test_route(url, mode, expected):
    assert model_route(url, mode) == (url.rstrip("/"), expected)


@pytest.mark.parametrize("name,expected", [
    ("gpt-6.2", "responses"), ("gpt-6.2-sol", "responses"), ("gpt-6.3-astra", "responses"),
    ("org/openai:GPT-6.2-Astra-2026-12-31", "responses"), ("gpt-6.10-next", "responses"),
    ("gpt-7", "responses"), ("gpt-10.0-test", "responses"),
    ("other-gpt-6.3", "chat_completions"), ("gpt-6.1-sol", "chat_completions"),
    ("gpt-5.20-test", "chat_completions"), ("deepseek-flash", "chat_completions"),
])
def test_default_protocol_and_override(name, expected):
    assert model_route(OPENAI, None, name)[1] == expected
    assert model_route(CUSTOM, None, name)[1] == expected
    assert model_route(CUSTOM, "chat_completions", name)[1] == "chat_completions"
    assert model_route(CUSTOM + "/chat/completions", None, name)[1] == "chat_completions"


def test_invalid_modes_and_legacy_snapshot():
    with pytest.raises(ValidationError):
        LocalOptions(api_mode="auto")
    with pytest.raises(ValidationError):
        ModelConfig(model="x", base_url=CUSTOM + "/responses", api_mode="chat_completions")
    stored = LocalConfig.model_validate({"model": {"model": "x", "api_mode": "auto"}})
    assert stored.model.api_mode is None


def stream(*events):
    response = BytesIO(b"".join(b"data: " + json.dumps(e).encode() + b"\n\n" for e in events))
    response.headers = Message()
    response.headers["Content-Type"] = "text/event-stream"
    return response


def test_gpt_responses_stateless_tool_continuation(tmp_path, monkeypatch):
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


@pytest.mark.parametrize("status,param", [
    (400, "reasoning_effort"), (400, "tools"), (401, "tools"),
    (403, "tools"), (429, "tools"), (503, "tools"),
])
@pytest.mark.parametrize("mode", [None, "responses", "chat_completions"])
def test_refusal_never_sends_a_second_request(monkeypatch, status, param, mode):
    urls = []

    def send(req, timeout):
        urls.append(req.full_url)
        body = json.dumps({"error": {"code": "unsupported_parameter", "param": param}})
        raise HTTPError(req.full_url, status, "", {}, BytesIO(body.encode()))

    monkeypatch.setattr(chat, "build_opener", lambda *_: SimpleNamespace(open=send))
    with pytest.raises(chat.ModelStatusError):
        chat.request_completion(ModelConfig(model="alias", base_url=OPENAI, api_mode=mode), {}, [], [])
    assert urls == [OPENAI + ("/responses" if mode == "responses" else "/chat/completions")]


def test_truncated_responses_stream_is_not_a_success(monkeypatch):
    monkeypatch.setattr(chat, "build_opener", lambda *_: SimpleNamespace(
        open=lambda *args, **kw: stream({"type": "response.created"})))
    with pytest.raises(ModelOutputError):
        chat.request_completion(ModelConfig(model="alias", base_url=OPENAI, api_mode="responses"), {}, [], [])
