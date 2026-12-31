"""Stateless Responses tool calls. Native continuation items never enter a trace."""

from __future__ import annotations

import json
import re

from .models import ModelOutputError


# Match local TypeScript RSI model IDs, including provider prefixes and dated variants.
_GPT_RESPONSES = re.compile(
    r"(?:[a-z0-9][a-z0-9_.-]*[/:])*gpt-6\.(?:[23]-(?:sol|astra)|3)(?:-\d{4}-\d{2}-\d{2})?",
    re.IGNORECASE | re.ASCII,
)


def uses_responses(model: str) -> bool:
    return _GPT_RESPONSES.fullmatch(model) is not None


class AssistantMessage(dict):
    """Only the ordinary chat fields are visible to JSON encoders."""

    native_output: list[dict] | None = None


def request_body(messages, tools, max_tokens):
    inputs = []
    for message in messages:
        native = getattr(message, "native_output", None)
        if native is not None:
            inputs.extend(native)
        elif message["role"] == "tool":
            inputs.append({"type": "function_call_output", "call_id": message["tool_call_id"],
                           "output": message["content"]})
        elif message["role"] == "assistant":
            if message.get("content"):
                inputs.append({"role": "assistant", "content": message["content"]})
            for call in message.get("tool_calls") or []:
                inputs.append({"type": "function_call", "call_id": call["id"], **call["function"]})
        else:
            inputs.append(message)
    return {
        "input": inputs,
        "tools": [{"type": "function", **tool["function"], "strict": False} for tool in tools],
        "store": False,
        "include": ["reasoning.encrypted_content"],
        **({"max_output_tokens": max_tokens} if max_tokens is not None else {}),
    }


def read_output(response):
    # A completed event contains the assembled output, including encrypted reasoning.
    result = None
    if response.headers.get_content_type() == "application/json":
        result = json.load(response)
    else:
        for line in response:
            if not line.startswith(b"data:"):
                continue
            data = line[5:].strip()
            if data == b"[DONE]":
                break
            event = json.loads(data)
            if not isinstance(event, dict):
                raise ModelOutputError("Invalid Responses event", subreason="invalid_envelope")
            if event.get("type") == "response.completed":
                result = event.get("response")
                break
            if event.get("type") in ("response.failed", "response.incomplete", "error"):
                raise ModelOutputError("Model response ended before completion", subreason="incomplete_response")
        else:
            raise ModelOutputError("Model response stream ended early", subreason="incomplete_response")
    if isinstance(result, dict) and result.get("status") in ("incomplete", "failed"):
        raise ModelOutputError("Model response ended before completion", subreason="incomplete_response")
    if (not isinstance(result, dict) or result.get("status") != "completed"
            or not isinstance(result.get("output"), list)):
        raise ModelOutputError("Invalid Responses envelope", subreason="invalid_envelope")
    text, calls = [], []
    for item in result["output"]:
        kind = item.get("type") if isinstance(item, dict) else None
        if kind == "reasoning":
            continue
        if kind == "function_call":
            calls.append({"type": "function", "id": item.get("call_id"),
                          "function": {"name": item.get("name"), "arguments": item.get("arguments")}})
        elif kind == "message" and item.get("role") == "assistant" and isinstance(item.get("content"), list):
            for part in item["content"]:
                if isinstance(part, dict) and part.get("type") == "refusal":
                    raise ModelOutputError("Model refused the request", subreason="refusal")
                if (not isinstance(part, dict) or part.get("type") != "output_text"
                        or not isinstance(part.get("text"), str)):
                    raise ModelOutputError("Model refused the request or returned invalid content", subreason="invalid_envelope")
                text.append(part["text"])
        else:
            raise ModelOutputError("Invalid Responses item", subreason="invalid_envelope")
    content = "".join(text)
    if not content and not calls:
        raise ModelOutputError("Model response contained no text or tool calls", subreason="empty_response")
    return {"role": "assistant", "content": content or None, "tool_calls": calls or None}, result["output"]
