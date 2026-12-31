"""Resolve a fixed wire protocol. Never probe the provider or retry another path."""

import re
from typing import Literal
from urllib.parse import urlsplit

ApiMode = Literal["responses", "chat_completions"]


_GPT_VERSION = re.compile(
    r"(?:[a-z0-9][a-z0-9_.-]*[/:])*gpt-([1-9]\d{0,8})(?:\.(\d{1,9}))?(?:-[a-z0-9][a-z0-9_.-]*)?",
    re.IGNORECASE | re.ASCII,
)


def _default_mode(model: str) -> ApiMode:
    version = _GPT_VERSION.fullmatch(model)
    if version and (int(version[1]), int(version[2] or 0)) >= (6, 2):
        return "responses"
    return "chat_completions"


def model_route(base_url: str | None, mode: ApiMode | None = None, model: str = "") -> tuple[str, ApiMode]:
    base = (base_url or "https://api.openai.com/v1").rstrip("/")
    url = urlsplit(base)
    if not url.path and url.scheme == "https" and url.hostname == "api.openai.com" and url.port in (None, 443):
        base += "/v1"
    for suffix, protocol in (("/responses", "responses"), ("/chat/completions", "chat_completions")):
        if base.endswith(suffix):
            if mode is not None and mode != protocol:
                raise ValueError("api_mode conflicts with the model endpoint")
            return base, protocol
    return base, mode or _default_mode(model)
