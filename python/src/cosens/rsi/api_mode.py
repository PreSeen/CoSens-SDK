"""Resolve a fixed wire protocol. Never probe the provider or retry another path."""

from typing import Literal
from urllib.parse import urlsplit

ApiMode = Literal["responses", "chat_completions"]


def model_route(base_url: str | None, mode: ApiMode | None = None) -> tuple[str, ApiMode]:
    base = (base_url or "https://api.openai.com/v1").rstrip("/")
    url = urlsplit(base)
    if not url.path and url.scheme == "https" and url.hostname == "api.openai.com" and url.port in (None, 443):
        base += "/v1"
    for suffix, protocol in (("/responses", "responses"), ("/chat/completions", "chat_completions")):
        if base.endswith(suffix):
            if mode is not None and mode != protocol:
                raise ValueError("api_mode conflicts with the model endpoint")
            return base, protocol
    return base, mode or "chat_completions"
