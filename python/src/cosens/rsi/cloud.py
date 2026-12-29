"""Cloud RSI: the same atoms as the local client, served by CoSens.

Learning runs on the CoSens service with CoSens models. The SDK uploads files
listed in `evidence` and the optional `recipe_reference`. Authentication uses
`COSENS_API_KEY`, as the Memory functions do, or an explicit OAuth `access_token`.
"""

from __future__ import annotations

import base64
import os
import re
from contextlib import closing
from datetime import timezone
from json import dumps
from pathlib import Path
from typing import Literal
from urllib.parse import quote, urlsplit
from urllib.request import url2pathname

import httpx
from pydantic import AwareDatetime, TypeAdapter, ValidationError

from .._credentials import INVALID_JSON, bearer_header, redact_data, safe_response_json
from .._user_agent import USER_AGENT
from ..memory import _bare_access_token
from .models import (
    TASK_INPUT_FILENAME,
    ClarificationMode,
    Conflict,
    EpisodeUUIDs,
    InvalidState,
    NotFound,
    RecipeReference,
    RSIError,
    RubricsContent,
    validate_task_input_text,
)

_RSI_API_PREFIX = "/api/rsi"
Region = Literal["CN", "CN-dev", "US", "US-dev"]
_REGION_GATEWAYS: dict[Region, str] = {
    "CN": "https://friday-rsi-cn.stardust-ai.com",
    "CN-dev": "https://friday-memeory-dev.rosettalab.top",
    "US": "https://rsi.cosens.ai",
    "US-dev": "https://rsi-dev.cosens.ai",
}
# The CoSens gateway accepts request bodies up to 10 MiB.
MAX_REQUEST_BYTES = 10 * 1024 * 1024
MAX_RECIPE_ZIP_BYTES = 8 * 1024 * 1024
_ERRORS = {"not_found": NotFound, "conflict": Conflict, "invalid_state": InvalidState}
_EVIDENCE_TIME = TypeAdapter(AwareDatetime)
_CLARIFICATION_MODE = TypeAdapter(ClarificationMode)
_EVIDENCE_TIME_SHAPE = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})",
    re.ASCII,
)


def _segment(value):
    if not isinstance(value, str) or not value or value in {".", ".."}:
        raise ValueError("ID must be a nonempty string")
    return quote(value, safe="")


def _upload(path, extra=None):
    file = Path(path)
    data = file.read_bytes()
    try:
        content, encoding = data.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        content, encoding = base64.b64encode(data).decode("ascii"), "base64"
    return {"name": file.name, "content": content, "encoding": encoding, **(extra or {})}


def _evidence(evidence, recipe_reference=None, *, append=False):
    """Build the upload body; an append may omit context_path when the context is unchanged."""
    reference = RecipeReference.model_validate(recipe_reference) if recipe_reference is not None else None
    if reference is not None and reference.recipe_version_id is not None:
        raise ValueError("recipe_reference.recipe_version_id requires local mode")
    if not isinstance(evidence, dict):
        raise ValueError("evidence needs context_path and files")
    if append:
        if not evidence.get("context_path") and not evidence.get("files"):
            raise ValueError("evidence needs context_path or files")
    elif not evidence.get("context_path"):
        raise ValueError("evidence needs context_path and files")
    created_at = evidence.get("created_at")
    if created_at is not None:
        message = "evidence.created_at must be an ISO 8601 date and time with a timezone"
        if not isinstance(created_at, str) or not _EVIDENCE_TIME_SHAPE.fullmatch(created_at):
            raise ValueError(message)
        try:
            _EVIDENCE_TIME.validate_python(created_at).astimezone(timezone.utc)
        except (ValidationError, OverflowError):
            raise ValueError(message) from None
    files = []
    for item in evidence.get("files", []):
        if not isinstance(item, dict) or not item.get("path") or not item.get("role"):
            raise ValueError("each evidence file needs path and role")
        if item["role"] == "recipe":
            raise ValueError("supply the Recipe using execution_create.recipe_reference")
        extra = {"role": item["role"]}
        if "verify_json_as" in item:
            extra["verify_json_as"] = item["verify_json_as"]
        files.append(_upload(item["path"], extra))
    if reference is not None:
        extra = {"role": "recipe"}
        if reference.recipe_id is not None:
            extra["recipe_id"] = reference.recipe_id
        files.append(_upload(reference.path, extra))
    body = {"files": files}
    if evidence.get("context_path"):
        body = {"context": _upload(evidence["context_path"]), **body}
    if created_at is not None:
        body["created_at"] = created_at
    return body


def _read_recipe_zip(path):
    if isinstance(path, str) and path.lower().startswith("file:"):
        url = urlsplit(path)
        if (
            url.netloc.lower() not in {"", "localhost"}
            or not url.path.startswith("/")
            or url.query
            or url.fragment
        ):
            raise ValueError("Recipe file URI must refer to a local path")
        path = url2pathname(url.path)
    file = Path(path)
    with file.open("rb") as stream:
        zip_bytes = stream.read(MAX_RECIPE_ZIP_BYTES + 1)
    if not 0 < len(zip_bytes) <= MAX_RECIPE_ZIP_BYTES:
        raise ValueError("Recipe ZIP must be nonempty and at most 8 MiB")
    return file.name, zip_bytes


def _validate_recipe_upload(recipe_id, idempotency_key):
    if recipe_id is not None and (
        not isinstance(recipe_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", recipe_id)
    ):
        raise ValueError("recipe_id must contain 1–64 letters, digits, underscores or hyphens")
    if idempotency_key is not None and (
        not isinstance(idempotency_key, str)
        or not idempotency_key
        or idempotency_key.strip() != idempotency_key
        or any(not 32 <= ord(char) <= 126 for char in idempotency_key)
    ):
        raise ValueError("idempotency_key must be a nonempty HTTP header value")


def _upload_rubrics(content):
    rubric = RubricsContent.model_validate(content)
    return rubric.model_dump(mode="json", exclude={"criteria": {"__all__": {"evidence"}}})


def _validate_virtual_user_id(value):
    if value is not None and (not isinstance(value, str) or not value or any(
        char.isspace() or ord(char) < 32 or ord(char) == 127 for char in value
    )):
        raise ValueError("virtual_user_id must be a nonempty header value")


def _region_gateway(region: Region | None) -> str | None:
    if region is None:
        return None
    if not isinstance(region, str) or region not in _REGION_GATEWAYS:
        raise ValueError("region must be 'CN', 'CN-dev', 'US', or 'US-dev'")
    return _REGION_GATEWAYS[region]


def _cloud_base_url(base_url=None, *, region: Region | None = None, option=None, required=True):
    gateway = _region_gateway(region)
    if base_url is None:
        base_url = gateway or os.environ.get("COSENS_RSI_BASE_URL") or None
    if base_url is None:
        if not required:
            return None
        options = f"{option}, region, or COSENS_RSI_BASE_URL" if option else "region or COSENS_RSI_BASE_URL"
        raise ValueError(f"set {options} for the RSI gateway")
    url = httpx.URL(base_url)
    value = str(url)
    if url.scheme not in {"http", "https"} or not url.host or url.userinfo or "?" in value or "#" in value:
        raise ValueError(f"{option or 'COSENS_RSI_BASE_URL'} must be an HTTP(S) address without embedded credentials, query or fragment")
    base = value.rstrip("/")
    return base if base.endswith(_RSI_API_PREFIX) else base + _RSI_API_PREFIX


def _recipe_destination(url, virtual_user_id):
    return {"base_url": _cloud_base_url(url), "virtual_user_id": virtual_user_id}


def _matches_recipe_destination(recorded, current):
    return (
        recorded.get("base_url") == current["base_url"]
        and recorded.get("virtual_user_id") == current["virtual_user_id"]
    )


def _local_upload_destination(shared_headers, base_url):
    virtual_user_id = httpx.Headers(shared_headers, encoding="iso-8859-1").get("X-Virtual-User-Id")
    return {
        "base_url": _cloud_base_url(base_url, option="config.rsi_base_url", required=False),
        "virtual_user_id": virtual_user_id,
    }


class _InvalidCloudResponse(ValueError):
    pass


class CloudRSIClient:
    """Cloud mode of RSIClient, backed by the CoSens service."""

    def __init__(
        self, *, api_key=None, access_token=None, region: Region | None = None, timeout=60.0, transport=None,
        virtual_user_id=None, _shared_headers=None, _gateway_url=None,
    ):
        if api_key is not None and access_token is not None:
            raise ValueError("give api_key or access_token, not both")
        base_url = _cloud_base_url(_gateway_url, region=region)
        headers = httpx.Headers(_shared_headers, encoding="iso-8859-1")
        if not headers:
            if access_token is not None:
                # An OAuth access token is always explicit: it never falls back to the environment.
                headers.update({"Authorization": f"Bearer {_bare_access_token(access_token)}", "X-Auth-Type": "mcp_access_token"})
            else:
                headers.update({"Authorization": bearer_header(api_key), "X-Auth-Type": "api_key"})
        elif headers.get("X-Auth-Type") == "api_key" and headers.get("Authorization", "").lower().split(" ", 1)[0] == "bearer":
            headers["Authorization"] = bearer_header(headers["Authorization"][7:])
        for name in ("Content-Type", "Content-Length", "Transfer-Encoding", "Idempotency-Key"):
            headers.pop(name, None)
        headers.setdefault("User-Agent", USER_AGENT)
        _validate_virtual_user_id(virtual_user_id)
        if virtual_user_id is not None:
            headers["X-Virtual-User-Id"] = virtual_user_id
        self._http = httpx.Client(
            base_url=base_url,
            headers=headers,
            timeout=timeout,
            transport=transport,
        )

    mode = "cloud"
    data_dir = None

    def close(self):
        self._http.close()

    def _request(self, method, path, *, json=None, params=None, files=None, data=None, headers=None):
        content = None
        headers = dict(headers or {})
        if json is not None:
            import json as _json

            content = _json.dumps(json, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
            if len(content) > MAX_REQUEST_BYTES:
                error = ValueError(
                    "upload exceeds the 10 MiB cloud request limit; send fewer or smaller files, or use local mode"
                )
                error.issues = [{"reason": "request_too_large", "actual": len(content), "limit": MAX_REQUEST_BYTES}]
                raise error
        try:
            response = self._http.request(
                method,
                path,
                content=content,
                params=params,
                files=files,
                data=data,
                headers=headers,
            )
        except httpx.HTTPError as failure:
            # Raise outside the handler so __context__ cannot expose the request.
            timed_out = isinstance(failure, httpx.TimeoutException)
            response = None
        if response is None:
            if timed_out:
                error = RSIError("CoSens RSI request timed out")
                error.code = "timeout"
            else:
                error = RSIError("CoSens RSI service could not be reached")
                error.code = "service_unavailable"
            raise error from None
        payload = safe_response_json(response)
        if response.is_success:
            if payload is INVALID_JSON:
                raise _InvalidCloudResponse("CoSens RSI returned invalid JSON")
            return payload
        detail = payload.get("error") if isinstance(payload, dict) else None
        detail = redact_data(detail, self._http.headers.get("Authorization")) if isinstance(detail, dict) else {}
        del payload
        code = detail.get("code")
        if not isinstance(code, str) or not code:
            code = f"http_{response.status_code}"
        message = detail.get("message") or f"CoSens RSI returned HTTP {response.status_code}"
        if response.status_code == 422 and code == "invalid_request":
            error = ValueError(message)
            error.status = response.status_code
            if isinstance(detail.get("issues"), list):
                error.issues = detail["issues"]
            raise error
        error = _ERRORS.get(code, RSIError)(message)
        error.code = code
        error.status = response.status_code
        raise error

    # Execution

    def execution_create(
        self, *, evidence, idempotency_key, recipe_reference=None,
        clarification_mode: ClarificationMode = "required",
    ):
        if not isinstance(idempotency_key, str) or not idempotency_key:
            raise ValueError("idempotency_key must be a nonempty string")
        clarification_mode = _CLARIFICATION_MODE.validate_python(clarification_mode)
        input_text = None
        if isinstance(evidence, dict) and "input_text" in evidence:
            input_text = validate_task_input_text(evidence["input_text"])
        body = {"idempotency_key": idempotency_key, **_evidence(evidence, recipe_reference)}
        episode_uuids = TypeAdapter(EpisodeUUIDs).validate_python(evidence.get("episode_uuids", []))
        if episode_uuids:
            body["episode_uuids"] = episode_uuids
        if clarification_mode != "required":
            body["clarification_mode"] = clarification_mode
        if input_text is not None:
            body["files"].append({
                "name": TASK_INPUT_FILENAME,
                "content": input_text,
                "encoding": "utf-8",
                "role": "input",
            })
        return self._request("POST", "/executions", json=body)

    def execution_get(self, execution_id):
        return self._request("GET", f"/executions/{_segment(execution_id)}")

    def execution_list(self, *, query=None):
        params = None
        if query is not None:
            ids = query.get("execution_ids")
            if not isinstance(ids, list):
                raise ValueError("query.execution_ids must be a list")
            if not ids:
                return []
            params = {"execution_ids": ",".join(ids)}
        return self._request("GET", "/executions", params=params)

    def execution_append_evidence(self, execution_id, *, evidence):
        if isinstance(evidence, dict) and "input_text" in evidence:
            raise ValueError("input_text requires execution_create")
        if isinstance(evidence, dict) and "episode_uuids" in evidence:
            raise ValueError("episode_uuids is only supported by execution_create")
        body = _evidence(evidence, append=True)
        return self._request("POST", f"/executions/{_segment(execution_id)}/evidence", json=body)

    def execution_cancel(self, execution_id):
        return self._request("POST", f"/executions/{_segment(execution_id)}/cancel")

    def execution_clarification_answer(self, execution_id, *, question_id, question_revision, answer):
        return self._request(
            "POST",
            f"/executions/{_segment(execution_id)}/clarifications",
            json={"question_id": question_id, "question_revision": question_revision, "answer": answer},
        )

    # Rubrics

    def rubrics_get(self, recipe_id: str, *, recipe_version_id: str):
        """Get the Rubrics used to generate the specified Recipe version."""
        return self._request(
            "GET", f"/recipes/{_segment(recipe_id)}/versions/{_segment(recipe_version_id)}/rubrics"
        )

    # Recipe

    def recipe_list(self, *, query=None):
        params = None
        if query is not None:
            ids = query.get("recipe_ids")
            if not isinstance(ids, list):
                raise ValueError("query.recipe_ids must be a list")
            if not ids:
                return []
            params = {"recipe_ids": ",".join(ids)}
        rows = self._request("GET", "/recipes", params=params)
        if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
            error = RSIError("CoSens RSI returned an invalid Recipe list")
            error.code = "invalid_response"
            raise error
        return [{key: value for key, value in row.items() if key != "status"} for row in rows]

    def recipes_upsert(
        self,
        path: str | Path,
        *,
        recipe_id: str | None = None,
        idempotency_key: str | None = None,
        rubrics: dict | None = None,
    ) -> dict[str, str]:
        """Upload a Recipe ZIP as a new Recipe or a new version of an existing one."""
        filename, zip_bytes = _read_recipe_zip(path)
        return self._recipes_upsert_bytes(
            filename, zip_bytes, recipe_id=recipe_id, idempotency_key=idempotency_key,
            rubrics=_upload_rubrics(rubrics) if rubrics is not None else None,
        )

    def _recipe_upload_destination(self):
        return _recipe_destination(self._http.base_url, self._http.headers.get("X-Virtual-User-Id"))

    def _recipes_upsert_bytes(self, filename, zip_bytes, *, recipe_id, idempotency_key, rubrics=None):
        _validate_recipe_upload(recipe_id, idempotency_key)
        fields = {
            key: value for key, value in {
                "recipe_id": recipe_id,
                "rubrics": dumps(rubrics, ensure_ascii=False, sort_keys=True) if rubrics is not None else None,
            }.items() if value is not None
        }
        return self._request(
            "POST",
            "/recipes_upsert",
            files={"file": (filename, zip_bytes, "application/zip")},
            data=fields or None,
            headers={"Idempotency-Key": idempotency_key} if idempotency_key is not None else None,
        )

    def recipe_get(self, recipe_id, *, version="active"):
        return self._request("GET", f"/recipes/{_segment(recipe_id)}", params={"version": version})

    def recipe_download(self, recipe_id: str, *, recipe_version_id: str) -> str:
        """Get the signed Recipe ZIP URL for an exact version."""
        path = f"/recipes/{_segment(recipe_id)}/versions/{_segment(recipe_version_id)}/download-url"
        try:
            receipt = self._request("POST", path)
        except _InvalidCloudResponse:
            receipt = None
        signed = receipt.get("url") if isinstance(receipt, dict) else None
        url = None
        if isinstance(signed, str) and not re.search(
            r"[\s\x00-\x1f\x7f\\#]|^https?://[^/?#]*@", signed, re.IGNORECASE
        ):
            try:
                url = httpx.URL(signed)
            except (ValueError, httpx.InvalidURL):
                pass
        if (
            url is None or url.scheme not in {"http", "https"} or not url.host
            or (url.port is not None and not 0 < url.port <= 65535)
        ):
            raise RSIError("CoSens RSI returned an invalid Recipe download URL")
        return signed

    def _download_recipe_zip(self, signed_url: str) -> bytes:
        # A raw Request uses the client transport and timeout without merging credentials or cookies.
        request = httpx.Request("GET", signed_url)
        try:
            with closing(self._http.send(request, stream=True, auth=None, follow_redirects=False)) as response:
                if response.status_code != 200:
                    error = RSIError(f"Recipe ZIP download returned HTTP {response.status_code}")
                    error.code = f"http_{response.status_code}"
                    error.status = response.status_code
                    raise error
                data = bytearray()
                for chunk in response.iter_bytes(chunk_size=64 * 1024):
                    if len(data) + len(chunk) > MAX_RECIPE_ZIP_BYTES:
                        raise RSIError("Recipe ZIP download exceeds 8 MiB")
                    data.extend(chunk)
                return bytes(data)
        except httpx.HTTPError:
            error = RSIError("Recipe ZIP could not be downloaded")
            error.code = "service_unavailable"
            raise error from None

    def recipe_test(self, *, execution_id, recipe_id, version_id, rubrics_version_id):
        return self._request(
            "POST",
            f"/executions/{_segment(execution_id)}/recipe-tests",
            json={"recipe_id": recipe_id, "version_id": version_id, "rubrics_version_id": rubrics_version_id},
        )

    def recipe_version_set_archived(self, recipe_id, *, version_id, archived):
        return self._request(
            "PUT",
            f"/recipes/{_segment(recipe_id)}/versions/{_segment(version_id)}/archived",
            json={"archived": archived},
        )

    def recipe_set_archived(self, recipe_id, *, archived):
        return self._request(
            "PUT", f"/recipes/{_segment(recipe_id)}/archived", json={"archived": archived}
        )

    def recover(
        self,
        *,
        recipe_id: str | None = None,
        previous_headers: dict[str, str] | None = None,
        retry_key: str | None = None,
    ):
        """The service recovers its own Workers; nothing to start locally."""
        if retry_key is not None:
            raise InvalidState("recover retry_key requires local mode")
        return {"started": 0}
