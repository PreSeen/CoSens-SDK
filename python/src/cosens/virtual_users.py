"""Virtual User management in the CoSens account service.

The account service takes the OAuth access token of a signed-in user and refuses
API keys, so every call needs ``access_token``. A Virtual User's ``vuId`` selects it
as ``virtual_user_id`` in the Memory functions and the cloud RSI client.
"""

import httpx

from ._credentials import INVALID_JSON, redact_data, safe_response_json
from ._user_agent import USER_AGENT
from .memory import _is_header_token, _path_part, _service_url, _transport_code

_ACCOUNT_URL = "https://api.cosens.ai"
_NAME_MAX = 160
_UNEXPECTED = "CoSens account service returned an unexpected response"


class VirtualUserError(RuntimeError):
    def __init__(self, message, *, status=None, code=None, request_id=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.request_id = request_id


async def create_virtual_user(*, name, access_token, base_url=None):
    """Create a Virtual User owned by the signed-in account."""
    stripped = name.strip() if isinstance(name, str) else ""
    if not stripped or len(stripped) > _NAME_MAX:
        raise ValueError(f"name must be 1–{_NAME_MAX} characters")
    return _virtual_user(await _request("POST", "/virtual-users", {"name": stripped}, access_token=access_token, base_url=base_url))


async def list_virtual_users(*, access_token, base_url=None):
    """List the Virtual Users the signed-in account owns or that are shared with it."""
    data = await _request("GET", "/virtual-users", access_token=access_token, base_url=base_url)
    if not isinstance(data, list):
        raise VirtualUserError(_UNEXPECTED, code="invalid_response")
    return [_virtual_user(item) for item in data]


async def get_virtual_user(virtual_user_id, *, access_token, base_url=None):
    """Read one Virtual User of the signed-in account."""
    try:
        segment = _path_part(virtual_user_id)
    except ValueError:
        raise ValueError("virtual_user_id must be a nonempty safe path segment") from None
    return _virtual_user(await _request("GET", f"/virtual-users/{segment}", access_token=access_token, base_url=base_url))


def _virtual_user(data):
    if not isinstance(data, dict) or not isinstance(data.get("vuId"), str):
        raise VirtualUserError(_UNEXPECTED, code="invalid_response")
    return data


async def _request(method, path, body=None, *, access_token, base_url):
    if not _is_header_token(access_token):
        raise ValueError("access_token must be a bare OAuth access token; the account service does not take API keys")
    service_url = _ACCOUNT_URL if base_url is None else _service_url(base_url)
    if not service_url.endswith("/api/v1"):
        service_url += "/api/v1"

    def redact(value):
        return redact_data(str(value), f"Bearer {access_token}")

    headers = {"User-Agent": USER_AGENT, "Accept": "application/json", "Authorization": f"Bearer {access_token}"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    try:
        async with httpx.AsyncClient(headers=headers, follow_redirects=False, timeout=30.0) as client:
            response = await client.request(method, service_url + path, json=body)
    except httpx.HTTPError as error:
        # Raise outside the handler so __context__ cannot expose the request.
        failure = _transport_code(error)
        response = None
    if response is None:
        message = "CoSens account service request timed out" if failure == "timeout" else "CoSens account service request failed"
        raise VirtualUserError(message, code=failure)

    status = response.status_code
    header = response.headers.get("x-request-id")
    request_id = redact(header) if header else None
    if 300 <= status < 400:
        raise VirtualUserError("CoSens redirects are not followed", status=status, request_id=request_id)
    payload = safe_response_json(response)
    if payload is INVALID_JSON:
        message = "CoSens account service returned invalid JSON" if response.is_success else response.reason_phrase
        raise VirtualUserError(
            redact(message), status=status, request_id=request_id,
            code="invalid_response" if response.is_success else None,
        )
    payload = payload if isinstance(payload, dict) else {}
    if request_id is None and isinstance(payload.get("requestId"), str) and payload["requestId"]:
        request_id = redact(payload["requestId"])
    error = payload.get("error")
    if not response.is_success or error is not None:
        error = error if isinstance(error, dict) else {}
        code = error.get("code")
        message = error.get("message")
        if message is None:
            message = response.reason_phrase or f"CoSens account service returned HTTP {status}"
        raise VirtualUserError(
            redact(message),
            status=status,
            code=redact(code) if code is not None else None,
            request_id=request_id,
        )
    if payload.get("data") is None:
        raise VirtualUserError(_UNEXPECTED, status=status, code="invalid_response", request_id=request_id)
    return payload["data"]
