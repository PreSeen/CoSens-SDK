"""Validation and error redaction shared by the cloud clients."""

import os


def service_key(api_key=None):
    if api_key is None:
        api_key = os.getenv("COSENS_API_KEY")
    if isinstance(api_key, str):
        api_key = api_key.strip(" \t\r\n")
        if api_key and api_key.isascii() and api_key.isprintable() and " " not in api_key:
            return api_key
    raise ValueError("Set COSENS_API_KEY to the bare CoSens API key")


def bearer_header(api_key):
    return "Bearer " + service_key(api_key)


def optional_key():
    """Wrappers keep the upstream client usable when CoSens is unavailable."""
    try:
        return service_key()
    except ValueError:
        return ""


def redact_data(value, authorization):
    """Redact after decoding JSON, including strings escaped on the wire."""
    if not authorization:
        return value
    secret = authorization[7:] if authorization[:7].lower() == "bearer " else authorization
    if not secret:
        return value

    def clean(item):
        if isinstance(item, str):
            return item.replace(secret, "[REDACTED]")
        if isinstance(item, list):
            return [clean(part) for part in item]
        if isinstance(item, dict):
            return {clean(key): clean(part) for key, part in item.items()}
        return item

    return clean(value)


INVALID_JSON = object()


def safe_response_json(response):
    """JSONDecodeError holds the original body. Never chain it into SDK errors."""
    try:
        return response.json()
    except ValueError:
        return INVALID_JSON
