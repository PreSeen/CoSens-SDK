"""Atomic asynchronous operations for the CoSens Memory service."""

import asyncio
from pathlib import Path
from urllib.parse import quote, urlencode, urlsplit, unquote

import httpx

from ._credentials import INVALID_JSON, bearer_header, redact_data, safe_response_json
from ._user_agent import USER_AGENT

_SERVICE_URL = "https://rsi.cosens.ai/api/memory"
_FILE_SERVICE_URL = "https://api.cosens.ai"


class MemoryError(RuntimeError):
    def __init__(self, message, *, status=None, code=None, request_id=None, details=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.request_id = request_id
        self.details = details


def _bounded_integer(value, name, minimum, maximum):
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or not minimum <= value <= maximum
    ):
        raise ValueError(f"{name} must be an integer from {minimum} to {maximum}")
    return value


def _is_header_token(value):
    # Printable ASCII only: httpx cannot encode other header values, and its error would carry the token.
    return isinstance(value, str) and bool(value) and value.isascii() and value.isprintable() and " " not in value


def _bare_access_token(value):
    if not _is_header_token(value):
        raise ValueError("access_token must be a bare OAuth access token")
    return value


def _path_part(value):
    if not isinstance(value, str) or not value or value in {".", ".."}:
        raise ValueError("resource ID must be a nonempty safe path segment")
    return quote(value, safe="")


async def memory_recall(*, query, token_budget=1000, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    return await _request(
        "POST",
        "/recall",
        {
            "query": query,
            "token_budget": _bounded_integer(token_budget, "token_budget", 1, 8000),
        },
        virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token,
    )


async def memory_experience_search(
    *, query, limit=10, virtual_user_id=None, base_url=None, api_key=None, access_token=None,
):
    """Retrieve experiences with their learned patterns when available."""
    body = {"query": query, "limit": _bounded_integer(limit, "limit", 1, 50)}
    return await _request("POST", "/experiences/search", body, virtual_user_id=virtual_user_id,
                          base_url=base_url, api_key=api_key, access_token=access_token)


async def memory_experience_upsert(
    *, experience_id, situation, action, result=None, pattern=None,
    virtual_user_id=None, base_url=None, api_key=None, access_token=None,
):
    """Save an experience or record an idempotent, revision-checked experience pattern."""
    body = {"experience_id": experience_id, "situation": situation, "action": action}
    if result is not None:
        body["result"] = result
    if pattern is not None:
        body["pattern"] = pattern
    return await _request("POST", "/experiences/upsert", body, virtual_user_id=virtual_user_id,
                          base_url=base_url, api_key=api_key, access_token=access_token)


async def memory_experience_batch(
    *, items, validate_only=False, virtual_user_id=None, base_url=None, api_key=None, access_token=None,
):
    """Validate or atomically apply the pattern events of one learning attempt."""
    if not isinstance(items, list) or not 1 <= len(items) <= 6 or type(validate_only) is not bool:
        raise ValueError("Expected 1–6 items and a boolean validate_only")
    return await _request(
        "POST", "/experiences/batch", {"items": items, "validate_only": validate_only},
        virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token,
    )


async def agent_memory_recall(*, query, thread_id=None, valid_at=None, sort_by=None, start_time=None, end_time=None, limit=None, detailed=None, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    body = {k: v for k, v in locals().items() if k not in ("virtual_user_id", "base_url", "api_key", "access_token") and v is not None}
    return await _request("POST", "/sdk/memory_recall", body, virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)


async def memory_get(*, uuid, object_type=None, hops=None, limit=None, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    body = {k: v for k, v in locals().items() if k not in ("virtual_user_id", "base_url", "api_key", "access_token") and v is not None}
    return await _request("POST", "/sdk/memory_get", body, virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)


async def timeline_get(*, thread_id, start_time=None, end_time=None, limit=None, order=None, include_summary=None, include_episodes=None, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    body = {k: v for k, v in locals().items() if k not in ("virtual_user_id", "base_url", "api_key", "access_token") and v is not None}
    return await _request("POST", "/sdk/timeline_get", body, virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)


async def recall_feedback(*, items, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    return await _request("POST", "/sdk/recall_feedback", {"items": items}, virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)

async def memory_write(*, data, created_at=None, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    if not isinstance(data, str) or not data.strip() or len(data.encode("utf-8")) > 30000:
        raise ValueError("data must be nonempty and at most 30000 UTF-8 bytes")
    body = {"data": data}
    if created_at is not None:
        body["created_at"] = created_at
    return await _request("POST", "/write", body, virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)


async def memory_delete(*, uuid, target_type, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    if not isinstance(uuid, str) or not uuid.strip():
        raise ValueError("uuid must be a nonempty string")
    if target_type not in ("episode", "entity", "edge", "document"):
        raise ValueError("invalid target_type")
    return await _request("POST", "/delete", {"uuid": uuid, "target_type": target_type}, virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)


async def user_get(*, query=None, include_private=False, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    """Read the selected user's profile; private memories are excluded by default."""
    if not isinstance(include_private, bool):
        raise ValueError("include_private must be a boolean")
    if query is not None and (not isinstance(query, str) or not query.strip()):
        raise ValueError("query must be a nonempty string")
    body = {"include_private": include_private}
    if query is not None:
        body["query"] = query
    return await _request("POST", "/user/get", body, virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)


async def memory_ingest(
    *,
    content,
    request_key,
    source_kind="decision",
    durable=True,
    source_id=None,
    expected_revision=None,
    virtual_user_id=None,
    base_url=None,
    api_key=None,
    access_token=None,
):
    if (
        not isinstance(request_key, str)
        or not request_key.strip()
        or len(request_key) > 256
        or any(ord(char) < 32 or ord(char) == 127 for char in request_key)
    ):
        raise ValueError(
            "request_key must be 1–256 characters without control characters"
        )
    body = {
        "content": content,
        "request_key": request_key,
        "source_kind": source_kind,
        "durable": durable,
    }
    if source_id is not None:
        if not isinstance(source_id, str) or not source_id.strip():
            raise ValueError("source_id must be a nonempty string")
        body["source_id"] = source_id
    if expected_revision is not None:
        body["expected_revision"] = _bounded_integer(
            expected_revision, "expected_revision", 0, 2**53 - 1
        )
    return await _request("POST", "/ingest", body, virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)


async def upload_file(*, path, filename=None, mime_type=None, unpack=False, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    """Store a local file in the CoSens file service, the first step of a document upload.

    Returns the stored file, including its ``file_id``. With ``unpack=True`` the file
    must be a zip, and the result holds ``files`` (one per unpacked file) and ``skipped``.
    ``base_url`` here is the file service address, not the Memory API URL.
    """
    if not isinstance(unpack, bool):
        raise ValueError("unpack must be a boolean")
    source = Path(path)
    form = {"scopeType": "personal", "logicalBucket": "memory-source"}
    if unpack:
        form["unpack"] = "true"
    name = source.name
    if filename is not None:
        if not isinstance(filename, str) or not filename.strip():
            raise ValueError("filename must be a nonempty string")
        name = form["filename"] = filename
    with source.open("rb") as content:
        try:
            payload = await _request(
                "POST",
                "/api/v1/files",
                form=form,
                files={"file": (name, content) if mime_type is None else (name, content, mime_type)},
                default_url=_FILE_SERVICE_URL,
                timeout=300.0,
                virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token,
            )
            if (not isinstance(payload, dict) or not isinstance(payload.get("data"), dict)
                    or (not unpack and (not isinstance(payload["data"].get("file_id"), str) or not payload["data"]["file_id"]))):
                raise MemoryError("CoSens file service returned an unexpected response", code="invalid_response")
        except (MemoryError, OSError, asyncio.CancelledError) as error:
            # The server may have stored the bytes even if its response was lost.
            rejected = isinstance(error, MemoryError) and error.status in (400, 401, 403, 404, 405, 413, 415, 422)
            error.upload_status = "rejected" if rejected else "unknown"
            raise
    return payload["data"]


async def document_upload(
    *,
    file_ids=None,
    file_id=None,
    path=None,
    file_base_url=None,
    thread_id=None,
    source=None,
    scope=None,
    mode=None,
    distill=None,
    summary=None,
    background=None,
    created_at=None,
    wait_seconds=None,
    virtual_user_id=None,
    base_url=None,
    api_key=None,
    access_token=None,
):
    """Ingest files stored with :func:`upload_file` as memory documents.

    Omitted parameters take the service defaults: ``scope="personal"``,
    ``mode="auto"``, ``distill="auto"`` and ``wait_seconds=0``.

    An accepted file is not necessarily processed: an entry of ``files`` may report
    ``status="failed"``, and it is confirmed searchable only when its ``recall_ready``
    is true. The service takes ``wait_seconds`` up to 3600, but a gateway ends a
    request at its own time limit (at most 60 seconds on the default one), which
    also covers accepting the files and loses the response and its ``batch_id``.
    Leave it 0 there unless a short wait is needed, and read the outcome later with
    :func:`get_document_batch` and the returned ``batch_id``.

    When every file is rejected, ``MemoryError.details["rejected"]`` lists each one
    with its ``error`` (``code``, ``message``, ``retryable``). When the request itself
    is invalid, ``MemoryError.details["errors"]`` lists the refused fields.
    """
    if sum(value is not None for value in (file_ids, file_id, path)) != 1:
        raise ValueError("provide exactly one of file_ids, file_id or path")
    if file_id is not None:
        file_ids = [file_id]
    if path is not None:
        if access_token is not None:
            if api_key is not None:
                raise ValueError("give api_key or access_token, not both")
            _bare_access_token(access_token)
        elif (base_url is None) != (api_key is None):
            raise ValueError("base_url and api_key must be supplied together")
        if base_url is not None:
            _service_url(base_url)
        if virtual_user_id is not None and (not isinstance(virtual_user_id, str) or not virtual_user_id or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in virtual_user_id)):
            raise ValueError("virtual_user_id must be a nonempty header value")
        if base_url is not None and file_base_url is None:
            raise ValueError("file_base_url is required with a custom Memory base_url")
        if file_base_url is not None and api_key is None and access_token is None:
            raise ValueError("api_key or access_token is required with file_base_url")
    elif file_base_url is not None:
        raise ValueError("file_base_url requires path")
    if wait_seconds is not None:
        _bounded_integer(wait_seconds, "wait_seconds", 0, 3600)
    if path is not None:
        stored = await upload_file(
            path=path, virtual_user_id=virtual_user_id, base_url=file_base_url,
            api_key=api_key if file_base_url is not None else None, access_token=access_token,
        )
        file_ids = [stored.get("file_id")]
    if (
        not isinstance(file_ids, (list, tuple))
        or not file_ids
        or not all(isinstance(item, str) and item for item in file_ids)
    ):
        raise ValueError("file_ids must be a nonempty list of file IDs")
    optional = {
        "thread_id": thread_id,
        "source": source,
        "scope": scope,
        "mode": mode,
        "distill": distill,
        "summary": summary,
        "background": background,
        "created_at": created_at,
        "wait_seconds": wait_seconds,
    }
    body = {"file_ids": list(file_ids), **{key: value for key, value in optional.items() if value is not None}}
    try:
        return await _request(
            "POST",
            "/document/upload",
            body,
            timeout=120.0 + (wait_seconds or 0),
            virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token,
        )
    except (Exception, asyncio.CancelledError) as error:
        if path is not None:
            # Preserve both the original exception (including cancellation) and the
            # uploaded file so callers can investigate before attempting a retry.
            error.file_id = file_ids[0]
            error.submission_status = "unknown"
        raise


async def get_document_batch(batch_id, *, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    """Read the processing status of an upload batch and of each of its files."""
    return await _request("GET", f"/document/batches/{_path_part(batch_id)}", virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)


async def get_memory_items(*, limit=200, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    limit = _bounded_integer(limit, "limit", 1, 500)
    return await _request("GET", f"/items?limit={limit}", virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)


async def get_memory_job(job_id, *, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    return await _request("GET", f"/jobs/{_path_part(job_id)}", virtual_user_id=virtual_user_id, base_url=base_url, api_key=api_key, access_token=access_token)


async def get_memory_experience(experience_id, *, revision=None, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    if virtual_user_id is not None:
        raise MemoryError(
            "Virtual User selection is not supported for experience details",
            status=400,
            code="VIRTUAL_USER_UNSUPPORTED_ROUTE",
        )
    suffix = "?" + urlencode({"revision": revision}) if revision is not None else ""
    return await _request("GET", f"/experiences/{_path_part(experience_id)}{suffix}", base_url=base_url, api_key=api_key, access_token=access_token)


async def get_memory(*, virtual_user_id=None, base_url=None, api_key=None, access_token=None):
    if virtual_user_id is not None:
        raise MemoryError(
            "Virtual User selection is not supported for memory overview",
            status=400,
            code="VIRTUAL_USER_UNSUPPORTED_ROUTE",
        )
    return await _request("GET", "", base_url=base_url, api_key=api_key, access_token=access_token)


async def _read_off_loop(stream):
    # httpx reads the files of a multipart body synchronously, even in an async client.
    chunks = iter(stream)
    while (chunk := await asyncio.to_thread(next, chunks, None)) is not None:
        yield chunk


# Plain HTTP is accepted only for a service on this machine.
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def _transport_code(error):
    return "timeout" if isinstance(error, httpx.TimeoutException) else "network_error"


def _service_url(base_url):
    if not isinstance(base_url, str) or not base_url or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in base_url) or "\\" in base_url:
        raise ValueError("base_url must be an absolute HTTPS URL")
    try:
        parts = urlsplit(base_url)
        parts.port  # Validate the port without retaining it.
    except ValueError:
        raise ValueError("base_url must be an absolute HTTPS URL") from None
    secure = parts.scheme == "https" or (parts.scheme == "http" and parts.hostname in _LOOPBACK_HOSTS)
    if not secure or not parts.hostname or parts.username is not None or parts.password is not None or "?" in base_url or "#" in base_url:
        raise ValueError("base_url must be an absolute HTTPS URL without credentials, query or fragment (plain HTTP only for localhost)")
    for segment in parts.path.split("/"):
        decoded = segment
        for _ in range(5):
            next_value = unquote(decoded)
            if next_value == decoded:
                break
            decoded = next_value
        if decoded in {".", ".."} or "/" in decoded or "\\" in decoded or "%" in decoded or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in decoded):
            raise ValueError("base_url path must not contain traversal or encoded separators")
    return base_url.rstrip("/")


async def _request(
    method, path, body=None, *, form=None, files=None, default_url=_SERVICE_URL, timeout=30.0,
    virtual_user_id=None, base_url=None, api_key=None, access_token=None,
):
    if virtual_user_id is not None and (not isinstance(virtual_user_id, str) or not virtual_user_id or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in virtual_user_id)):
        raise ValueError("virtual_user_id must be a nonempty header value")
    if access_token is not None:
        # An OAuth access token is always explicit: it never falls back to the environment.
        if api_key is not None:
            raise ValueError("give api_key or access_token, not both")
        authorization = f"Bearer {_bare_access_token(access_token)}"
        auth_type = "mcp_access_token"
    else:
        if (base_url is None) != (api_key is None):
            raise ValueError("base_url and api_key must be supplied together")
        authorization = bearer_header(api_key)
        auth_type = "api_key"
    service_url = default_url if base_url is None else _service_url(base_url)
    headers = httpx.Headers({
        "User-Agent": USER_AGENT,
        "X-Auth-Type": auth_type,
        "Authorization": authorization,
    })
    if virtual_user_id is not None:
        headers["X-Virtual-User-Id"] = virtual_user_id
    if base_url is not None:
        headers["X-CoSens-Auth-Type"] = auth_type

    def redact(value):
        return redact_data(value, headers["Authorization"])

    try:
        async with httpx.AsyncClient(
            headers=headers,
            follow_redirects=False,
            timeout=timeout,
        ) as client:
            request = client.build_request(method, service_url + path, json=body, data=form, files=files)
            if files is not None:
                request = httpx.Request(
                    method, request.url, headers=request.headers,
                    content=_read_off_loop(request.stream), extensions=request.extensions,
                )
            response = await client.send(request)
    except httpx.HTTPError as error:
        # Keep only the code: raising here would chain the request into __context__.
        failure = _transport_code(error)
        response = None
    if response is None:
        message = "CoSens Memory request timed out" if failure == "timeout" else "CoSens Memory request failed"
        raise MemoryError(message, code=failure)

    status = response.status_code
    header = response.headers.get("x-request-id")
    request_id = redact(header) if header else None
    if 300 <= status < 400:
        raise MemoryError(
            "CoSens gateway redirects are not followed",
            status=status,
            request_id=request_id,
        )
    payload = safe_response_json(response)
    if payload is INVALID_JSON:
        message = (
            "CoSens Memory returned invalid JSON"
            if response.is_success
            else response.reason_phrase
        )
        raise MemoryError(
            redact(message), status=status, request_id=request_id,
            code="invalid_response" if response.is_success else None,
        ) from None

    if not response.is_success:
        payload = redact(payload) if isinstance(payload, dict) else {}
        error = payload.get("error")
        error = error if isinstance(error, dict) else {}
        detail = payload.get("detail")
        structured = detail if isinstance(detail, dict) else {}
        message = (
            error.get("message")
            or structured.get("message")
            or detail
            or payload.get("message")
            or redact(response.reason_phrase)
        )
        code = error.get("code", structured.get("code", payload.get("error_code")))
        details = error.get("details", structured.get("details"))
        if details is None and isinstance(detail, list):
            details = {"errors": detail}
        raise MemoryError(
            str(message),
            status=status,
            code=str(code) if code is not None else None,
            request_id=request_id,
            details=details,
        )
    return payload
