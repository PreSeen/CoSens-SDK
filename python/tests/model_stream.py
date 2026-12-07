"""Fake model endpoints answer with the same server-sent chunks as real ones."""

import json


def stream_body(message, finish_reason="stop"):
    delta = {key: value for key, value in message.items() if key != "tool_calls"}
    if message.get("tool_calls"):
        delta["tool_calls"] = [
            {"index": index, **call} for index, call in enumerate(message["tool_calls"])
        ]
    chunk = {"choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}]}
    return f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode()
