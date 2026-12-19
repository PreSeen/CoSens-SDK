"""Validation and error redaction shared by the cloud clients."""

import os


def bearer_header(api_key):
    if api_key is None:
        api_key = os.getenv("COSENS_API_KEY")
    if isinstance(api_key, str):
        api_key = api_key.strip(" \t\r\n")
        if api_key and api_key.isascii() and api_key.isprintable() and " " not in api_key:
            return "Bearer " + api_key
    del api_key
    raise ValueError("Set COSENS_API_KEY to the bare CoSens API key")


def redact_data(value, authorization):
    """Redact after decoding JSON, including strings escaped on the wire."""
    if not authorization:
        return value
    secret = authorization.removeprefix("Bearer ")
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
