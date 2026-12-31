"""Wire protocol for the model calls made by an RSI node."""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from http.client import HTTPException
from typing import Literal
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from pydantic import BaseModel, Field, PrivateAttr

from .._user_agent import USER_AGENT
from . import responses
from .models import ModelOutputError, RSIError


class ModelStatusError(Exception):
    def __init__(self, status_code):
        super().__init__("Model endpoint rejected the request")
        self.status_code = status_code


class ModelTimeout(RSIError):
    code = "timeout"


class ModelUnavailable(RSIError):
    code = "model_unavailable"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class FunctionCall(BaseModel):
    name: str = Field(min_length=1)
    arguments: str


class ToolCall(BaseModel):
    id: str = Field(min_length=1)
    type: Literal["function"]
    function: FunctionCall


class Assistant(BaseModel):
    _finish_reason: str | None = PrivateAttr(default=None)
    _native_output: list[dict] | None = PrivateAttr(default=None)
    role: Literal["assistant"]
    content: str | None = None
    tool_calls: list[ToolCall] | None = None
    reasoning_content: str | None = None


class FunctionDelta(BaseModel):
    name: str | None = None
    arguments: str | None = None


class ToolCallDelta(BaseModel):
    index: int
    id: str | None = None
    type: str | None = None
    function: FunctionDelta | None = None


class Delta(BaseModel):
    refusal: str | None = None
    content: str | None = None
    reasoning_content: str | None = None
    tool_calls: list[ToolCallDelta] | None = None


class ChunkChoice(BaseModel):
    index: int = 0
    delta: Delta = Field(default_factory=Delta)
    finish_reason: str | None = None


class Chunk(BaseModel):
    choices: list[ChunkChoice] = Field(default_factory=list, max_length=1)
    error: object = None


def _tool_parameters(schema):
    """Some chat templates discard $defs. Inline our acyclic Pydantic contracts."""
    root = schema.model_json_schema()
    definitions = root.pop("$defs", {})

    def inline(value, path=()):
        if isinstance(value, list):
            return [inline(item, path) for item in value]
        if not isinstance(value, dict):
            return value
        if "$ref" in value:
            ref = value["$ref"]
            key = ref.removeprefix("#/$defs/")
            if key == ref or key not in definitions or key in path:
                raise ValueError(f"Unsupported RSI tool schema reference: {ref}")
            resolved = inline(definitions[key], (*path, key))
            return {**resolved, **inline({k: v for k, v in value.items() if k != "$ref"}, path)}
        return {key: inline(item, path) for key, item in value.items()}

    return inline(root)


def function_definition(name, description, schema):
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": _tool_parameters(schema),
        },
    }


@dataclass
class Tool:
    name: str
    description: str
    schema: type[BaseModel]
    handler: Callable

    def definition(self):
        return function_definition(self.name, self.description, self.schema)

    def invoke(self, arguments):
        args = self.schema.model_validate(arguments)
        return self.handler(**args.model_dump())


def read_stream(lines):
    """Join the server-sent chunks of one completion into its final message."""
    content, reasoning, calls, finish = [], [], {}, None
    for line in lines:
        if not line.startswith(b"data:"):
            continue
        data = line[len(b"data:") :].strip()
        if data == b"[DONE]":
            break
        try:
            raw = json.loads(data)
        except (ValueError, RecursionError):
            raise ModelOutputError("Unreadable model event", subreason="unreadable_json", finish_reason=finish) from None
        # A truncated delta can fail validation before its finish marker is seen.
        choices = raw.get("choices") if isinstance(raw, dict) else None
        if isinstance(choices, list) and choices and isinstance(choices[0], dict):
            marker = choices[0].get("finish_reason")
            if marker in ("length", "content_filter"):
                reason = "output_truncated" if marker == "length" else "content_filtered"
                raise ModelOutputError("Model response ended before completion", subreason=reason, finish_reason=marker)
            finish = marker or finish
        try:
            chunk = Chunk.model_validate(raw)
        except (ValueError, RecursionError):
            raise ModelOutputError("Invalid model response envelope", subreason="invalid_envelope",
                                   finish_reason=finish) from None
        if chunk.error is not None:
            raise ModelUnavailable("Model request could not be completed")
        for choice in chunk.choices:
            if choice.index != 0:
                raise ModelOutputError("Invalid model response envelope", subreason="invalid_envelope",
                                       finish_reason=finish)
            delta = choice.delta
            if delta.refusal:
                raise ModelOutputError("Model refused the request", subreason="refusal", finish_reason=finish)
            if delta.content is not None:
                content.append(delta.content)
            if delta.reasoning_content is not None:
                reasoning.append(delta.reasoning_content)
            for part in delta.tool_calls or []:
                call = calls.setdefault(
                    part.index, {"id": "", "name": "", "arguments": []}
                )
                call["id"] = part.id or call["id"]
                if part.function:
                    call["name"] = part.function.name or call["name"]
                    call["arguments"].append(part.function.arguments or "")
    # A connection closed early looks like a clean end of body.
    if finish is None:
        raise ModelUnavailable("Model response stream ended early")
    message = {"role": "assistant", "content": "".join(content) if content else None}
    if reasoning:
        message["reasoning_content"] = "".join(reasoning)
    if calls:
        message["tool_calls"] = [
            {
                "id": call["id"],
                "type": "function",
                "function": {
                    "name": call["name"],
                    "arguments": "".join(call["arguments"]),
                },
            }
            for _, call in sorted(calls.items())
        ]
    try:
        reply = Assistant.model_validate(message)
    except ValueError:
        raise ModelOutputError("Invalid model response envelope", subreason="invalid_envelope",
                               finish_reason=finish) from None
    reply._finish_reason = ModelOutputError.safe_finish(finish)
    return reply


def request_completion(config, headers, messages, tools):
    base = (config.base_url or "https://api.openai.com/v1").rstrip("/")
    use_responses = base.endswith("/responses") or (
        not base.endswith("/chat/completions") and responses.uses_responses(config.model)
    )
    suffix = "/responses" if use_responses else "/chat/completions"
    body = responses.request_body(messages, tools, config.max_tokens) if use_responses else {
        "messages": messages,
        "tools": tools,
        **({"max_tokens": config.max_tokens} if config.max_tokens is not None else {}),
    }
    body.update(
        model=config.model,
        tool_choice="required" if len(tools) == 1 and tools[0]["function"]["name"] in ("Assessment", "Analysis") else "auto",
        stream=True,  # Long generations outlast proxy idle timeouts.
    )
    request = Request(
        base if base.endswith(suffix) else base + suffix,
        headers={
            "content-type": "application/json",
            "user-agent": USER_AGENT,
            **{name.lower(): value for name, value in headers.items()},
        },
        method="POST",
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
    )
    try:
        with build_opener(NoRedirect()).open(
            request, timeout=config.timeout
        ) as response:
            if use_responses:
                raw, output = responses.read_output(response)
                message = Assistant.model_validate(raw)
                message._native_output = output
            else:
                message = read_stream(response)
    except HTTPError as error:
        error.close()
        raise ModelStatusError(error.code) from None
    except TimeoutError:
        raise ModelTimeout("Model request timed out") from None
    except URLError as error:
        if isinstance(error.reason, TimeoutError):
            raise ModelTimeout("Model request timed out") from None
        raise ModelUnavailable("Model request could not be completed") from None
    except (OSError, HTTPException):
        raise ModelUnavailable("Model request could not be completed") from None
    except json.JSONDecodeError:
        raise ModelOutputError("Unreadable model response", subreason="unreadable_json") from None
    except (ValueError, RecursionError):
        raise ModelOutputError("Invalid model response envelope", subreason="invalid_envelope") from None
    ids = [call.id for call in message.tool_calls or []]
    if len(set(ids)) != len(ids):
        raise ModelOutputError("Model repeated tool call IDs in one response", subreason="duplicate_tool_call_id",
                               finish_reason=message._finish_reason)
    return message
