"""Recover only the authorized desktop user request from a sealed conversation."""

from __future__ import annotations

import json
import re
from pathlib import Path

from .models import TASK_INPUT_FILENAME, validate_task_input_text


def replay_host(confirmation_ref, files, data_dir):
    """Only desktop authoring without explicit input_text needs a transcript lookup."""
    match = re.fullmatch(r"([a-z][a-z0-9-]*)-authoring:[^:]+", confirmation_ref)
    if not match:
        return None
    for file in files:
        if file["role"] != "input":
            continue
        path = Path(file["path"])
        if file["path"] == file["snapshot"] and path.name == TASK_INPUT_FILENAME:
            return None
        # Cloud SDKs send input_text as an input file. The service stages it
        # under uploads/<batch digest>/<ordinal>-task-input.txt before enqueue.
        if (path.parent.parent == data_dir / "uploads"
                and re.fullmatch(r"[a-f0-9]{40}", path.parent.name)
                and re.fullmatch(r"[0-9]{4}-" + re.escape(TASK_INPUT_FILENAME), path.name)):
            return None
    return match[1]


def _creation_only(text, marked):
    # Full matches only. A command followed by business data is itself a task.
    command = text.strip()
    if re.fullmatch(r"/rsi[。.!！?？]*", command, re.I):
        return True
    if re.fullmatch(r"(?:please\s+)?(?:create|make|generate|save)\s+(?:a\s+|this\s+)?recipe(?:\s+please)?[.!?]*",
                    command, re.I):
        return True
    compact = re.sub(r"\s+", "", command)
    if marked and re.fullmatch(r"(?:确认|确定|创建|生成|确认创建|确认生成)[。.!！?？]*", compact):
        return True
    action = re.sub(r"^请?(?:麻烦你?)?(?:帮我|给我|为我)?", "", compact)
    action = re.sub(r"^(?:把|将)?(?:以上|上面|刚才|这个|这次|这段|本次)的?(?:对话|任务|内容|流程|操作)?", "", action)
    return bool(re.fullmatch(
        r"(?:生成|创建|制作|保存|整理|提炼|总结|做|转)(?:一下|成|为)?(?:一?个|一份)?"
        r"(?:recipe|配方)(?:吧|一下|好吗|可以吗)?[。.!！?？]*", action, re.I,
    ))


def _completed(reply):
    if not reply or reply.get("type") != "assistant" or reply.get("finish") != "stop" or reply.get("error"):
        return False
    time = reply.get("time")
    end = time.get("completed") if isinstance(time, dict) else None
    return type(end) in (int, float) and end > 0


def replay_turns(context: str, host: str) -> list[dict]:
    """Only completed desktop requests within the current uninterrupted chain are eligible."""
    try:
        data = json.loads(context)
    except (ValueError, RecursionError):
        return []
    if (not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != 1
            or not isinstance(data.get("feedback"), str)):
        return []
    messages = data.get("messages")
    if not isinstance(messages, list) or not messages or not isinstance(messages[-1], dict) or not _completed(messages[-1]):
        return []

    turns = []
    current = last_user = reply = None

    def seal():
        nonlocal last_user
        if current is None:
            return
        user = messages[current]
        metadata = user.get("metadata") or {}
        try:
            text = validate_task_input_text(user.get("text"))
        except ValueError:
            text = None
        if not text or not _completed(reply) or metadata.get(f"{host}.client") != "desktop":
            turns.clear()
            last_user = None
            return
        text = re.sub(r"^\s*/rsi\s+(?=\S)", "", text, flags=re.I)
        marked = metadata.get(f"{host}.intent") == "recipe-authoring"
        if (not turns or turns[-1]["index"] != current) and not _creation_only(text, marked):
            turns.append({"index": current, "text": text})

    for index, message in enumerate(messages):
        if not isinstance(message, dict) or not isinstance(message.get("type"), str):
            return []
        metadata = message.get("metadata")
        if metadata is not None and not isinstance(metadata, dict):
            return []
        kind = message["type"]
        if kind in ("user", "idle"):
            seal()
            if kind == "idle" and message.get("outcome") not in (None, "succeeded"):
                turns.clear()
                last_user = None
            current = index if kind == "user" else None
            if current is not None:
                last_user = current
            reply = None
        elif kind == "assistant":
            reply = message
        elif kind == "synthetic":
            source = (metadata or {}).get("source")
            current = last_user if source in ("subagent", "experimental_image_generate") else None
            if current is None:
                turns.clear()
                last_user = None
            reply = None
    if current is None:
        return []
    seal()
    return turns


def valid_prior_turns(turns, prior):
    eligible = {turn["index"] for turn in turns[:-1]}
    return (isinstance(prior, list) and all(type(i) is int and i in eligible for i in prior)
            and len(set(prior)) == len(prior))


def replay_user_request(context: str, host: str, prior=None) -> str | None:
    """Resolve selected indices against the original snapshot, never model-authored text."""
    turns = replay_turns(context, host)
    if not turns or (prior is not None and not valid_prior_turns(turns, prior)):
        return None
    selected = set(prior or ())
    selected.add(turns[-1]["index"])
    return "\n\n".join(turn["text"] for turn in turns if turn["index"] in selected)
