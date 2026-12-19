"""Identify the user input in a model request without modifying it."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Turn:
    text: str | None
    continuation: bool


def parse_turn(request: dict) -> Turn:
    items = request.get("messages", request.get("input"))
    if isinstance(items, str):
        return Turn(items, False)
    if not isinstance(items, (list, tuple)) or not items:
        return Turn(None, False)
    last = items[-1]
    if not isinstance(last, dict):
        return Turn(None, False)
    if last.get("role") == "tool" or last.get("type") == "function_call_output":
        return Turn(None, True)
    if last.get("role") != "user":
        return Turn(None, False)
    content = last.get("content")
    if isinstance(content, str):
        return Turn(content, False)
    if isinstance(content, (list, tuple)):
        texts = [part.get("text") for part in content if isinstance(part, dict) and part.get("type") in ("text", "input_text") and isinstance(part.get("text"), str)]
        return Turn("\n".join(texts) or None, False)
    return Turn(None, False)
