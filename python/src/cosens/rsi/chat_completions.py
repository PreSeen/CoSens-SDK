"""Wire protocol for the model calls made by an RSI node."""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from http.client import HTTPException
from typing import Literal
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from pydantic import BaseModel, Field, PrivateAttr, ValidationError

from .._user_agent import USER_AGENT
from . import responses
from .api_mode import model_route, protocol_rejected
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
    _native_output: list[dict] | None = PrivateAttr(default=None)
    _selected_protocol: str | None = PrivateAttr(default=None)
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
        chunk = Chunk.model_validate_json(data)
        if chunk.error is not None:
            raise ModelUnavailable("Model request could not be completed")
        for choice in chunk.choices:
            if choice.index != 0:
                raise ModelOutputError("Invalid model response envelope")
            finish = choice.finish_reason or finish
            delta = choice.delta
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
    if finish in {"length", "content_filter"}:
        raise ModelOutputError("Model response ended before completion")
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
    return Assistant.model_validate(message)


def request_completion(config, headers, messages, tools):
    base, protocol, negotiate = model_route(config.base_url, config.api_mode)
    try:
        message = _send(config, headers, messages, tools, base, protocol, negotiate)
    except _UnsupportedProtocol:
        protocol = "chat_completions" if protocol == "responses" else "responses"
        message = _send(config, headers, messages, tools, base, protocol, False)
    if negotiate:
        message._selected_protocol = protocol
    return message


class _UnsupportedProtocol(Exception):
    pass


def _send(config, headers, messages, tools, base, protocol, negotiate):
    use_responses = protocol == "responses"
    suffix = "/responses" if use_responses else "/chat/completions"
    body = responses.request_body(messages, tools, config.max_tokens) if use_responses else {
        "messages": messages,
        "tools": tools,
        **({"max_tokens": config.max_tokens} if config.max_tokens is not None else {}),
    }
    body.update(
        model=config.model,
        tool_choice="required" if len(tools) == 1 and tools[0]["function"]["name"] == "Assessment" else "auto",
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
        with error:
            if (negotiate and error.code in (400, 404, 405, 422)
                    and not any(m["role"] in ("tool", "assistant") for m in messages)):
                try:
                    raw = error.read(8193)
                    data = json.loads(raw) if len(raw) <= 8192 else None
                except (OSError, HTTPException, ValueError, RecursionError):
                    data = None
                if isinstance(data, dict) and protocol_rejected(error.code, data.get("error")):
                    raise _UnsupportedProtocol from None
        raise ModelStatusError(error.code) from None
    except TimeoutError:
        raise ModelTimeout("Model request timed out") from None
    except URLError as error:
        if isinstance(error.reason, TimeoutError):
            raise ModelTimeout("Model request timed out") from None
        raise ModelUnavailable("Model request could not be completed") from None
    except (OSError, HTTPException):
        raise ModelUnavailable("Model request could not be completed") from None
    except (ValidationError, ValueError, RecursionError):
        raise ModelOutputError("Invalid model response envelope") from None
    ids = [call.id for call in message.tool_calls or []]
    if len(set(ids)) != len(ids):
        raise ModelOutputError("Model repeated tool call IDs in one response")
    return message
