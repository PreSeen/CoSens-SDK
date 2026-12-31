"""Select the model wire protocol without interpreting model IDs."""

from __future__ import annotations

from typing import Literal
from urllib.parse import urlsplit

ApiMode = Literal["auto", "responses", "chat_completions"]


def model_route(base_url: str | None, mode: ApiMode = "auto") -> tuple[str, str, bool]:
    base = (base_url or "https://api.openai.com/v1").rstrip("/")
    url = urlsplit(base)
    official = url.scheme == "https" and url.hostname == "api.openai.com" and url.port in (None, 443)
    if official and not url.path:
        base += "/v1"
    for suffix, protocol in (("/responses", "responses"), ("/chat/completions", "chat_completions")):
        if base.endswith(suffix):
            if mode not in ("auto", protocol):
                raise ValueError("api_mode conflicts with the model endpoint")
            return base, protocol, False
    if mode != "auto":
        return base, mode, False
    return base, "responses" if official else "chat_completions", True


def protocol_rejected(status, error):
    if status not in (400, 404, 405, 422) or not isinstance(error, dict):
        return False
    code = error.get("code")
    return code in (
        "unsupported_endpoint", "endpoint_not_supported", "unsupported_protocol",
        "unsupported_tools", "tool_calling_not_supported", "function_calling_not_supported",
    ) or (code == "unsupported_parameter" and error.get("param") == "tools")
