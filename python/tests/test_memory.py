import asyncio
import io
import json
import threading
from functools import partial
from pathlib import Path

import httpx
import pytest

from cosens import (
    MemoryError,
    document_upload,
    get_document_batch,
    get_memory,
    get_memory_experience,
    get_memory_items,
    get_memory_job,
    memory_experience_batch,
    memory_experience_search,
    memory_experience_upsert,
    memory_ingest,
    memory_recall,
    upload_file,
)


@pytest.mark.asyncio
async def test_experience_calls_keep_oauth_and_virtual_user_out_of_body(monkeypatch):
    paths = []

    def mock(request):
        paths.append(request.url.path)
        assert request.headers["authorization"] == "Bearer fixture-token"
        assert request.headers["x-auth-type"] == "mcp_access_token"
        assert request.headers["x-virtual-user-id"] == "vu_demo"
        assert b"fixture-token" not in request.content and b"vu_demo" not in request.content
        return httpx.Response(200, json={"items": []})

    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    options = {"access_token": "fixture-token", "virtual_user_id": "vu_demo"}
    item = {"experience_id": "e1", "situation": "Delivery", "action": "Verify"}
    await memory_experience_search(query="delivery", **options)
    await memory_experience_upsert(**item, **options)
    await memory_experience_batch(items=[item], validate_only=True, **options)
    assert paths == [f"/api/memory/experiences/{name}" for name in ("search", "upsert", "batch")]


def test_memory_atoms_1026_contract(monkeypatch):
    requests = []
    prefix = "/api/memory"
    source = {"source_id": "source-1", "revision": 1}

    def mock(request):
        assert request.url.host == "rsi.cosens.ai"
        assert request.headers["authorization"] == "Bearer fixture-key"
        assert request.headers["x-auth-type"] == "api_key"
        assert request.headers["user-agent"].startswith("cosens-sdk-python/")
        requests.append(
            (
                request.method,
                request.url.raw_path.decode(),
                json.loads(request.content) if request.content else None,
            )
        )
        if request.url.path == prefix + "/ingest":
            return httpx.Response(200, json={**source, "job_id": "job-2"})
        if request.url.path == prefix + "/items":
            return httpx.Response(200, json={"sources": [source]})
        return httpx.Response(200, json={"items": [{"id": "episode-3"}]})

    monkeypatch.setenv("COSENS_API_KEY", "fixture-key")
    client = partial(httpx.AsyncClient, transport=httpx.MockTransport(mock))
    monkeypatch.setattr(httpx, "AsyncClient", client)

    async def run():
        assert (await memory_recall(query="intent"))["items"] == [{"id": "episode-3"}]
        receipt = await memory_ingest(
            content="decision",
            request_key="request-1",
            durable=False,
            source_id="source-1",
            expected_revision=0,
        )
        assert receipt == {**source, "job_id": "job-2"}
        assert (await get_memory_items())["sources"] == [source]
        await get_memory_job("job/1")
        await get_memory_experience("exp/1", revision=2)
        await get_memory()
        with pytest.raises(ValueError):
            await get_memory_job("..")
        with pytest.raises(ValueError):
            await memory_recall(query="intent", token_budget=8001)

    asyncio.run(run())
    assert requests == [
        ("POST", prefix + "/recall", {"query": "intent", "token_budget": 1000}),
        (
            "POST",
            prefix + "/ingest",
            {
                "content": "decision",
                "request_key": "request-1",
                "source_kind": "decision",
                "durable": False,
                "source_id": "source-1",
                "expected_revision": 0,
            },
        ),
        ("GET", prefix + "/items?limit=200", None),
        ("GET", prefix + "/jobs/job%2F1", None),
        ("GET", prefix + "/experiences/exp%2F1?revision=2", None),
        ("GET", prefix, None),
    ]


def test_memory_errors_redact_key_and_reject_redirects(monkeypatch):
    def mock(request):
        assert request.url.host == "rsi.cosens.ai"
        if request.url.path.endswith("/recall"):
            return httpx.Response(302, headers={"location": "https://example.test/"})
        return httpx.Response(
            401,
            json={"error": {"message": "invalid fixture-key", "code": "denied"}},
            headers={"x-request-id": "request-1"},
        )

    monkeypatch.setenv("COSENS_API_KEY", "fixture-key")
    client = partial(httpx.AsyncClient, transport=httpx.MockTransport(mock))
    monkeypatch.setattr(httpx, "AsyncClient", client)

    async def run():
        with pytest.raises(MemoryError, match=r"invalid \[REDACTED\]") as exc:
            await get_memory()
        assert (exc.value.status, exc.value.code, exc.value.request_id) == (
            401,
            "denied",
            "request-1",
        )
        with pytest.raises(MemoryError, match="redirects are not followed") as exc:
            await memory_recall(query="intent")
        assert exc.value.status == 302

    asyncio.run(run())


def test_virtual_user_selection_is_per_call_and_unsupported_methods_reject(monkeypatch):
    seen = []
    def mock(request):
        seen.append((request.url.path, request.headers.get("x-virtual-user-id")))
        return httpx.Response(200, json={})
    monkeypatch.setenv("COSENS_API_KEY", "fixture-key")
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    async def run():
        await asyncio.gather(
            memory_recall(query="a", virtual_user_id="vu_a"),
            memory_ingest(content="b", request_key="k", virtual_user_id="vu_b"),
            get_memory_items(virtual_user_id="vu_b"), get_memory_job("j", virtual_user_id="vu_a"), get_memory_items(),
        )
        with pytest.raises(MemoryError) as exc:
            await get_memory(virtual_user_id="vu_a")
        assert (exc.value.status, exc.value.code) == (400, "VIRTUAL_USER_UNSUPPORTED_ROUTE")
        with pytest.raises(MemoryError) as exc:
            await get_memory_experience("e", virtual_user_id="vu_a")
        assert (exc.value.status, exc.value.code) == (400, "VIRTUAL_USER_UNSUPPORTED_ROUTE")
    asyncio.run(run())
    assert set(seen) == {("/api/memory/recall", "vu_a"), ("/api/memory/ingest", "vu_b"), ("/api/memory/items", None), ("/api/memory/items", "vu_b"), ("/api/memory/jobs/j", "vu_a")}


def test_explicit_service_and_key_are_per_call_and_fail_closed(monkeypatch):
    requests = []
    def mock(request):
        requests.append((str(request.url), request.headers['authorization'], request.headers.get('x-cosens-auth-type'), request.headers.get('x-virtual-user-id')))
        return httpx.Response(200, json={})
    monkeypatch.setenv('COSENS_API_KEY', 'ambient-key')
    monkeypatch.setattr(httpx, 'AsyncClient', partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    async def run():
        await asyncio.gather(
            memory_recall(query='a', base_url='https://regional.example/memory', api_key='region-key', virtual_user_id='vu_a'),
            get_memory_items(),
            memory_ingest(content='b', request_key='k', base_url='https://stage.example/api/memory/', api_key='stage-key'),
            get_memory_job('j', base_url='https://regional.example/memory', api_key='region-key'),
            get_memory_experience('e', revision=2, base_url='https://regional.example/memory', api_key='region-key'),
            get_memory(base_url='https://stage.example/api/memory/', api_key='stage-key'),
        )
        with pytest.raises(ValueError):
            await get_memory(base_url='https://regional.example/memory')
        with pytest.raises(ValueError):
            await get_memory_experience('e', api_key='explicit')
        with pytest.raises(ValueError):
            await get_memory(base_url='http://example.test/memory', api_key='explicit')
        for url in ['http://example.test/memory', 'https://user:pw@example.test/a', 'https://example.test/a?x=1', 'https://example.test/a#x', 'https://example.test/a/../b', 'https://example.test/a/%2e%2e/b', 'https://example.test/a%2fb', 'https://example.test/a\\b', 'https://@example.test/a', 'https://example.test/a/%00b']:
            with pytest.raises(ValueError):
                await memory_recall(query='a', base_url=url, api_key='explicit')
        with pytest.raises(ValueError):
            await memory_recall(query='a', base_url='https://regional.example/memory')
        with pytest.raises(ValueError):
            await memory_recall(query='a', api_key='explicit')
    asyncio.run(run())
    assert set(requests) == {
        ('https://regional.example/memory/recall','Bearer region-key','api_key','vu_a'),
        ('https://rsi.cosens.ai/api/memory/items?limit=200','Bearer ambient-key',None,None),
        ('https://stage.example/api/memory/ingest','Bearer stage-key','api_key',None),
        ('https://regional.example/memory/jobs/j','Bearer region-key','api_key',None),
        ('https://regional.example/memory/experiences/e?revision=2','Bearer region-key','api_key',None),
        ('https://stage.example/api/memory','Bearer stage-key','api_key',None),
    }


def test_two_step_document_upload(monkeypatch, tmp_path):
    requests = []

    def mock(request):
        requests.append((str(request.url), dict(request.headers), request.read()))
        if request.url.path.endswith("/api/v1/files"):
            return httpx.Response(201, json={"result": "success", "code": 201, "data": {"file_id": "file_1"}})
        return httpx.Response(200, json={"ok": True, "batch_id": "batch-1", "files": [], "rejected": []})

    monkeypatch.setenv("COSENS_API_KEY", "fixture-key")
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    document = tmp_path / "report.pdf"
    document.write_bytes(b"%PDF-bytes")

    async def run():
        stored = await upload_file(path=document, virtual_user_id="vu_a")
        assert stored == {"file_id": "file_1"}
        await upload_file(path=str(document), filename="bundle.zip", mime_type="application/zip", unpack=True,
                          base_url="https://files.example/root/", api_key="region-key")
        assert (await document_upload(file_ids=[stored["file_id"]], virtual_user_id="vu_a"))["batch_id"] == "batch-1"
        await document_upload(
            file_ids=("file_1", "file_2"), thread_id="t", source={"channel": "document", "workspace_id": "w"},
            scope="team:team_1", mode="graph", distill=False, summary="s", background="b",
            created_at="2026-12-01T10:00:00+08:00", wait_seconds=60,
        )
        for file_ids in ([], "file_1", [""], None):
            with pytest.raises(ValueError):
                await document_upload(file_ids=file_ids)
        with pytest.raises(ValueError):
            await document_upload(file_ids=["file_1"], wait_seconds=3601)
        for removed in ("ingest_mode", "source_kind", "uploaded_at", "filename", "content_base64"):
            with pytest.raises(TypeError):
                await document_upload(file_ids=["file_1"], **{removed: "x"})

    asyncio.run(run())
    assert [url for url, _, _ in requests] == [
        "https://api.cosens.ai/api/v1/files",
        "https://files.example/root/api/v1/files",
        "https://rsi.cosens.ai/api/memory/document/upload",
        "https://rsi.cosens.ai/api/memory/document/upload",
    ]
    _, headers, body = requests[0]
    assert headers["authorization"] == "Bearer fixture-key"
    assert headers["x-auth-type"] == "api_key"
    assert headers["x-virtual-user-id"] == "vu_a"
    assert headers["content-type"].startswith("multipart/form-data; boundary=")
    assert b'name="scopeType"\r\n\r\npersonal' in body
    assert b'name="logicalBucket"\r\n\r\nmemory-source' in body
    assert b'name="file"; filename="report.pdf"' in body and b"%PDF-bytes" in body
    assert b'name="unpack"' not in body and b'name="filename"' not in body
    assert requests[2][1]["x-virtual-user-id"] == "vu_a"
    _, headers, body = requests[1]
    assert headers["authorization"] == "Bearer region-key"
    assert b'name="unpack"\r\n\r\ntrue' in body
    assert b'name="filename"\r\n\r\nbundle.zip' in body
    assert b'name="file"; filename="bundle.zip"\r\nContent-Type: application/zip' in body
    assert json.loads(requests[2][2]) == {"file_ids": ["file_1"]}
    assert json.loads(requests[3][2]) == {
        "file_ids": ["file_1", "file_2"], "thread_id": "t", "source": {"channel": "document", "workspace_id": "w"},
        "scope": "team:team_1", "mode": "graph", "distill": False, "summary": "s", "background": "b",
        "created_at": "2026-12-01T10:00:00+08:00", "wait_seconds": 60,
    }


def test_file_service_errors_keep_their_code(monkeypatch, tmp_path):
    def mock(request):
        return httpx.Response(413, json={"result": "failed", "code": 413, "error_code": "file_size_exceeded",
                                         "message": "too large for fixture-key"})

    monkeypatch.setenv("COSENS_API_KEY", "fixture-key")
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    document = tmp_path / "a.txt"
    document.write_text("a")
    with pytest.raises(MemoryError, match=r"too large for \[REDACTED\]") as exc:
        asyncio.run(upload_file(path=document))
    assert (exc.value.status, exc.value.code) == (413, "file_size_exceeded")


def test_a_fully_rejected_upload_keeps_the_reason_of_every_file(monkeypatch):
    rejected = [{"position": 1, "file_id": "file_1", "source_status": "rejected",
                 "error": {"code": "FILE_NOT_FOUND", "message": "not found for fixture-key", "retryable": False}}]

    def mock(request):
        return httpx.Response(422, json={"ok": False, "error": {
            "code": "DOCUMENT_UPLOAD_REJECTED", "message": "Every file of the upload is rejected",
            "details": {"rejected": rejected}}})

    monkeypatch.setenv("COSENS_API_KEY", "fixture-key")
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    with pytest.raises(MemoryError) as exc:
        asyncio.run(document_upload(file_ids=["file_1"]))
    assert (exc.value.status, exc.value.code) == (422, "DOCUMENT_UPLOAD_REJECTED")
    assert exc.value.details["rejected"][0]["error"] == {
        "code": "FILE_NOT_FOUND", "message": "not found for [REDACTED]", "retryable": False,
    }


def test_error_details_redact_a_key_that_json_would_escape(monkeypatch):
    key = 'fixture"key\\1'

    def mock(request):
        return httpx.Response(422, json={"error": {
            "code": "DOCUMENT_UPLOAD_REJECTED", "message": "rejected",
            "details": {key: [{"message": f"echo {key}", "retryable": False, "position": 1}]}}})

    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    with pytest.raises(MemoryError) as exc:
        asyncio.run(document_upload(file_ids=["file_1"], api_key=key, base_url="https://files.example/root"))
    assert exc.value.details == {"[REDACTED]": [{"message": "echo [REDACTED]", "retryable": False, "position": 1}]}


def test_a_batch_is_read_by_its_id_and_invalid_fields_are_kept(monkeypatch):
    seen = []

    def mock(request):
        seen.append((request.method, request.url.raw_path.decode()))
        if request.method == "GET":
            return httpx.Response(200, json={"ok": True, "batch_id": "batch/1", "status": "running", "files": []})
        return httpx.Response(422, json={"detail": [{"loc": ["body", "file_ids"], "msg": "repeated fixture-key"}]})

    monkeypatch.setenv("COSENS_API_KEY", "fixture-key")
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    assert asyncio.run(get_document_batch("batch/1"))["status"] == "running"
    assert seen == [("GET", "/api/memory/document/batches/batch%2F1")]
    with pytest.raises(MemoryError) as exc:
        asyncio.run(document_upload(file_ids=["file_1", "file_1"]))
    assert exc.value.details == {"errors": [{"loc": ["body", "file_ids"], "msg": "repeated [REDACTED]"}]}


def test_an_uploaded_file_is_read_outside_the_event_loop(monkeypatch):
    readers = set()

    class Recording(io.BytesIO):
        def read(self, *args):
            readers.add(threading.get_ident())
            return super().read(*args)

    def mock(request):
        assert request.headers["content-length"] == str(len(request.content))
        assert "transfer-encoding" not in request.headers
        assert b"x" * 200_000 in request.content
        return httpx.Response(201, json={"result": "success", "data": {"file_id": "file_1"}})

    monkeypatch.setenv("COSENS_API_KEY", "fixture-key")
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    monkeypatch.setattr(Path, "open", lambda self, *args, **kwargs: Recording(b"x" * 200_000))
    assert asyncio.run(upload_file(path="report.pdf")) == {"file_id": "file_1"}
    assert readers and threading.get_ident() not in readers


def test_user_get_selects_virtual_user_and_excludes_private(monkeypatch):
    from cosens import user_get
    def mock(request):
        assert request.url.path == '/api/memory/user/get'
        assert request.headers['x-virtual-user-id'] == 'vu-test'
        assert json.loads(request.content) == {'include_private': False}
        return httpx.Response(200, json={'profile': []})
    monkeypatch.setenv('COSENS_API_KEY', 'fixture-key')
    monkeypatch.setattr(httpx, 'AsyncClient', partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    assert asyncio.run(user_get(virtual_user_id='vu-test')) == {'profile': []}


def test_user_get_contract_identity_and_endpoint_are_per_call(monkeypatch):
    from cosens import user_get
    seen = []
    def mock(request):
        seen.append((str(request.url), request.headers['authorization'],
                     request.headers.get('x-virtual-user-id'), json.loads(request.content)))
        return httpx.Response(200, json={'profile': []})
    monkeypatch.setenv('COSENS_API_KEY', 'ambient')
    monkeypatch.setattr(httpx, 'AsyncClient', partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    async def run():
        await user_get(query='work', include_private=True, virtual_user_id='vu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                       base_url='https://region.example/api/memory', api_key='regional-key')
        await user_get()
    asyncio.run(run())
    assert seen == [
        ('https://region.example/api/memory/user/get', 'Bearer regional-key',
         'vu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {'query': 'work', 'include_private': True}),
        ('https://rsi.cosens.ai/api/memory/user/get', 'Bearer ambient', None, {'include_private': False}),
    ]
    with pytest.raises(ValueError):
        asyncio.run(user_get(base_url='https://region.example/api/memory'))
    with pytest.raises(ValueError):
        asyncio.run(user_get(query=' '))
    with pytest.raises(ValueError):
        asyncio.run(user_get(include_private='false'))
    assert len(seen) == 2


def test_user_get_propagates_gateway_failure(monkeypatch):
    from cosens import user_get
    monkeypatch.setenv('COSENS_API_KEY', 'fixture-key')
    monkeypatch.setattr(httpx, 'AsyncClient', partial(httpx.AsyncClient, transport=httpx.MockTransport(
        lambda request: httpx.Response(403, json={'error': {'code': 'DENIED', 'message': 'access denied'}}))))
    with pytest.raises(MemoryError) as exc:
        asyncio.run(user_get())
    assert exc.value.status == 403
    assert exc.value.code == 'DENIED'


def test_document_upload_one_call_regional_identity(monkeypatch, tmp_path):
    requests = []
    def mock(request):
        requests.append((str(request.url), dict(request.headers), request.read()))
        if request.url.path.endswith('/api/v1/files'):
            return httpx.Response(201, json={'data': {'file_id': 'file_1'}})
        return httpx.Response(200, json={'batch_id': 'batch_1'})
    monkeypatch.setattr(httpx, 'AsyncClient', partial(httpx.AsyncClient, transport=httpx.MockTransport(mock)))
    path = tmp_path / 'report.txt'
    path.write_text('content')
    async def run():
        for region in ('cn', 'us'):
            common = dict(base_url=f'https://{region}.example/memory', file_base_url=f'https://{region}.example/files', api_key='key', virtual_user_id='vu_1')
            assert (await document_upload(path=path, **common))['batch_id'] == 'batch_1'
        await document_upload(file_id='existing', base_url='https://cn.example/memory', api_key='key')
        with pytest.raises(ValueError):
            await document_upload(path=path, base_url='https://cn.example/memory', api_key='key')
        with pytest.raises(ValueError):
            await document_upload(path=path, file_id='existing')
    asyncio.run(run())
    assert [x[0] for x in requests] == ['https://cn.example/files/api/v1/files', 'https://cn.example/memory/document/upload', 'https://us.example/files/api/v1/files', 'https://us.example/memory/document/upload', 'https://cn.example/memory/document/upload']
    assert all(x[1].get('x-virtual-user-id') == 'vu_1' for x in requests[:4])
    assert json.loads(requests[1][2]) == {'file_ids': ['file_1']}
    assert json.loads(requests[4][2]) == {'file_ids': ['existing']}


def test_one_call_preserves_uploaded_file_on_timeout_and_cancellation(monkeypatch, tmp_path):
    import cosens.memory as memory
    path = tmp_path / 'report.txt'
    path.write_text('content')
    cause = RuntimeError('original cause')
    timeout = memory.MemoryError('request timed out')
    timeout.__cause__ = cause
    calls = []
    async def upload(**kwargs):
        calls.append('file')
        return {'file_id': 'file_123'}
    async def run():
        for error in (timeout, asyncio.CancelledError()):
            async def fail(*args, **kwargs):
                calls.append('submit')
                raise error
            monkeypatch.setattr(memory, '_request', fail)
            with pytest.raises(type(error)) as caught:
                await memory.document_upload(path=path)
            assert caught.value is error
            assert error.file_id == 'file_123'
            assert error.submission_status == 'unknown'
        assert timeout.__cause__ is cause
    monkeypatch.setattr(memory, 'upload_file', upload)
    asyncio.run(run())
    assert calls == ['file', 'submit', 'file', 'submit']


def test_file_upload_lost_response_preserves_error_and_has_no_file_id(monkeypatch, tmp_path):
    import cosens.memory as memory
    path = tmp_path / 'report.txt'
    path.write_text('content')
    errors = [memory.MemoryError('timeout'), asyncio.CancelledError()]
    calls = []
    async def run():
        for error in errors:
            async def fail(*args, **kwargs):
                calls.append(args[1])
                raise error
            monkeypatch.setattr(memory, '_request', fail)
            with pytest.raises(type(error)) as caught:
                await memory.document_upload(path=path)
            assert caught.value is error
            assert error.upload_status == 'unknown'
            assert not hasattr(error, 'file_id')
    asyncio.run(run())
    assert calls == ['/api/v1/files', '/api/v1/files']


def test_upload_read_failure_after_partial_stream_has_unknown_outcome(monkeypatch, tmp_path):
    import cosens.memory as memory
    path = tmp_path / 'report.txt'
    path.write_text('content')
    failure = OSError('file read failed')
    calls = []
    async def broken_stream(stream):
        calls.append('partial body')
        yield b'partial body'
        raise failure
    async def receive(request):
        calls.append(request.url.path)
        await request.aread()
        return httpx.Response(200, json={'data': {'file_id': 'unexpected'}})
    monkeypatch.setenv('COSENS_API_KEY', 'fixture-key')
    monkeypatch.setattr(memory, '_read_off_loop', broken_stream)
    monkeypatch.setattr(httpx, 'AsyncClient', partial(httpx.AsyncClient, transport=httpx.MockTransport(receive)))
    async def run():
        with pytest.raises(OSError) as caught:
            await memory.document_upload(path=path)
        assert caught.value is failure
        assert failure.upload_status == 'unknown'
        assert not hasattr(failure, 'file_id')
    asyncio.run(run())
    assert calls == ['partial body']


@pytest.mark.asyncio
async def test_rejected_upload_has_known_outcome(tmp_path, monkeypatch):
    from cosens import memory
    async def reject(*args, **kwargs):
        raise memory.MemoryError('too large', status=413)
    monkeypatch.setattr(memory, '_request', reject)
    path = tmp_path/'file'
    path.write_text('test')
    with pytest.raises(memory.MemoryError) as exc:
        await memory.upload_file(path=path, api_key='test')
    assert exc.value.upload_status == 'rejected'
