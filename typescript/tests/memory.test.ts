import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  MemoryError,
  memoryRecall,
  memoryExperienceBatch,
  memoryIngest,
  getMemoryItems,
  getMemoryJob,
  getMemoryExperience,
  getMemory,
  uploadFile,
  documentUpload, getDocumentBatch,
} from '../src/index.js';

function useFixtureKey(t: import('node:test').TestContext) {
  const previous = process.env.COSENS_API_KEY;
  process.env.COSENS_API_KEY = 'fixture-key';
  t.after(() => {
    if (previous === undefined) delete process.env.COSENS_API_KEY;
    else process.env.COSENS_API_KEY = previous;
  });
}

const unsupportedVirtualUserRoute = (error: unknown) =>
  error instanceof MemoryError &&
  error.status === 400 &&
  error.code === 'VIRTUAL_USER_UNSUPPORTED_ROUTE';

test('Memory atoms send the six 10-26 requests', async (t) => {
  const requests: Array<[string, string, unknown]> = [];
  const source = { source_id: 'source-1', revision: 1 };
  useFixtureKey(t);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Authorization'), 'Bearer fixture-key');
    assert.equal(headers.get('X-Auth-Type'), 'api_key');
    assert.match(headers.get('User-Agent') ?? '', /^cosens-typescript\/\d+\.\d+\.\d+/);
    assert.equal(init?.redirect, 'manual');
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, 'https://rsi.cosens.ai');
    requests.push([
      init!.method!,
      parsed.pathname + parsed.search,
      init?.body ? JSON.parse(String(init.body)) : null,
    ]);
    if (parsed.pathname.endsWith('/ingest')) return Response.json({ ...source, job_id: 'job-2' });
    if (parsed.pathname.endsWith('/items')) return Response.json({ sources: [source] });
    return Response.json({ items: [{ id: 'episode-3' }] });
  });

  assert.deepEqual((await memoryRecall({ query: 'intent' })).items, [
    { id: 'episode-3' },
  ]);
  const receipt = await memoryIngest({
    content: 'decision',
    requestKey: 'request-1',
    durable: false,
    sourceId: 'source-1',
    expectedRevision: 0,
  });
  assert.deepEqual(receipt, { ...source, job_id: 'job-2' });
  assert.deepEqual((await getMemoryItems()).sources, [source]);
  await getMemoryJob('job/1');
  await getMemoryExperience('exp/1', { revision: 2 });
  await getMemory();

  const prefix = '/api/memory';
  assert.deepEqual(requests, [
    ['POST', prefix + '/recall', { query: 'intent', token_budget: 1000 }],
    [
      'POST',
      prefix + '/ingest',
      {
        content: 'decision',
        request_key: 'request-1',
        source_kind: 'decision',
        durable: false,
        source_id: 'source-1',
        expected_revision: 0,
      },
    ],
    ['GET', prefix + '/items?limit=200', null],
    ['GET', prefix + '/jobs/job%2F1', null],
    ['GET', prefix + '/experiences/exp%2F1?revision=2', null],
    ['GET', prefix, null],
  ]);
  assert.throws(() => getMemoryJob('..'), TypeError);
  assert.throws(
    () => memoryRecall({ query: 'intent', tokenBudget: 8001 }),
    TypeError,
  );
  assert.equal(requests.length, 6);
});

test('Memory atoms redact authentication and refuse gateway redirects', async (t) => {
  useFixtureKey(t);
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    assert.equal(init?.redirect, 'manual');
    return Response.json(
      { error: { message: 'invalid fixture-key', code: 'denied' } },
      { status: 401, headers: { 'x-request-id': 'request-1' } },
    );
  });
  await assert.rejects(
    getMemory(),
    (error: unknown) =>
      error instanceof MemoryError &&
      error.status === 401 &&
      error.code === 'denied' &&
      error.requestId === 'request-1' &&
      error.message === 'invalid [REDACTED]',
  );
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async () =>
    Response.redirect('https://example.test/', 302),
  );
  await assert.rejects(getMemory(), {
    name: 'MemoryError',
    status: 302,
  });
});

test('virtual user selection is per call and unsupported operations reject', async (t) => {
  useFixtureKey(t);
  const seen: Array<[string, string | null]> = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push([new URL(String(url)).pathname, new Headers(init?.headers).get('x-virtual-user-id')]);
    return Response.json({});
  });
  await Promise.all([
    memoryRecall({ query: 'a', virtualUserId: 'vu_a' }),
    memoryIngest({ content: 'b', requestKey: 'k', virtualUserId: 'vu_b' }),
    getMemoryItems({ virtualUserId: 'vu_b' }), getMemoryJob('j', { virtualUserId: 'vu_a' }), getMemoryItems(),
  ]);
  assert.deepEqual(seen, [
    ['/api/memory/recall', 'vu_a'], ['/api/memory/ingest', 'vu_b'],
    ['/api/memory/items', 'vu_b'], ['/api/memory/jobs/j', 'vu_a'], ['/api/memory/items', null],
  ]);
  assert.throws(() => getMemory({ virtualUserId: 'vu_a' }), unsupportedVirtualUserRoute);
  assert.throws(() => getMemoryExperience('e', { virtualUserId: 'vu_a' }), unsupportedVirtualUserRoute);
});

test('virtual_user_id is rejected by every Memory call before any request', async (t) => {
  useFixtureKey(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const snake = { name: 'TypeError', message: /virtual_user_id is not an option; use virtualUserId/ };
  for (const selection of [
    { virtual_user_id: 'vu_a' },
    { virtual_user_id: '' },
    { virtual_user_id: undefined },
    { virtualUserId: 'vu_b', virtual_user_id: 'vu_b' },
  ]) {
    const options = selection as never;
    await assert.rejects(memoryRecall({ query: 'a', ...selection } as never), snake);
    await assert.rejects(memoryIngest({ content: 'b', requestKey: 'k', ...selection } as never), snake);
    await assert.rejects(getMemoryItems(options), snake);
    await assert.rejects(getMemoryJob('j', options), snake);
    assert.throws(() => getMemory(options), snake);
    assert.throws(() => getMemoryExperience('e', options), snake);
  }
  await assert.rejects(
    getMemoryItems({ virtualUserId: '' }),
    { name: 'TypeError', message: /virtualUserId must be a nonempty header value/ },
  );
  assert.equal(fetch.mock.callCount(), 0);
});

test('explicit Memory service and key are per call and fail closed', async (t) => {
  useFixtureKey(t);
  const seen: Array<[string, string | null, string | null, string | null]> = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const h = new Headers(init?.headers);
    seen.push([String(url), h.get('authorization'), h.get('x-cosens-auth-type'), h.get('x-virtual-user-id')]);
    assert.equal(init?.redirect, 'manual');
    return Response.json({});
  });
  await Promise.all([
    memoryRecall({ query: 'a', baseUrl: 'https://regional.example/memory', apiKey: 'region-key', virtualUserId: 'vu_a' }),
    getMemoryItems(),
    memoryIngest({content: 'b', requestKey: 'k', baseUrl: 'https://stage.example/api/memory/', apiKey: 'stage-key'}),
    getMemoryJob('j', {baseUrl: 'https://regional.example/memory', apiKey: 'region-key'}),
    getMemoryExperience('e', {revision: 2, baseUrl: 'https://regional.example/memory', apiKey: 'region-key'}),
    getMemory({baseUrl: 'https://stage.example/api/memory/', apiKey: 'stage-key'}),
  ]);
  assert.deepEqual(seen, [
    ['https://regional.example/memory/recall', 'Bearer region-key', 'api_key', 'vu_a'],
    ['https://rsi.cosens.ai/api/memory/items?limit=200', 'Bearer fixture-key', null, null],
    ['https://stage.example/api/memory/ingest', 'Bearer stage-key', 'api_key', null],
    ['https://regional.example/memory/jobs/j', 'Bearer region-key', 'api_key', null],
    ['https://regional.example/memory/experiences/e?revision=2', 'Bearer region-key', 'api_key', null],
    ['https://stage.example/api/memory', 'Bearer stage-key', 'api_key', null],
  ]);
  await assert.rejects(getMemory({baseUrl: 'https://regional.example/memory'}), TypeError);
  await assert.rejects(getMemoryExperience('e', {apiKey: 'explicit'}), TypeError);
  await assert.rejects(getMemory({baseUrl: 'http://example.test/memory', apiKey: 'explicit'}), TypeError);
  assert.throws(
    () => getMemory({baseUrl: 'https://regional.example/memory', apiKey: 'explicit', virtualUserId: 'vu_a'}),
    unsupportedVirtualUserRoute,
  );
  for (const baseUrl of ['http://example.test/a', 'https://u:p@example.test/a', 'https://example.test/a?x=1', 'https://example.test/a#x', 'https://example.test/a/../b', 'https://example.test/a/%2e%2e/b', 'https://example.test/a%2fb', 'https://example.test/a\\b', 'https://@example.test/a', 'https://example.test/a/%00b'])
    await assert.rejects(memoryRecall({query:'a', baseUrl, apiKey:'explicit'}), TypeError);
  await assert.rejects(memoryRecall({query:'a', baseUrl:'https://regional.example/memory'}), TypeError);
  await assert.rejects(memoryRecall({query:'a', apiKey:'explicit'}), TypeError);
  assert.equal(seen.length, 6);
});

test('a null explicit key never sends the ambient key to a custom service', async (t) => {
  useFixtureKey(t);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return Response.json({});
  });
  await assert.rejects(
    memoryRecall({
      query: 'a',
      baseUrl: 'https://regional.example/memory',
      apiKey: null as unknown as string,
    }),
    TypeError,
  );
  assert.equal(calls, 0);
});

function fixtureFile(t: import('node:test').TestContext, name: string, content: string) {
  const directory = mkdtempSync(join(tmpdir(), 'cosens-upload-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, name);
  writeFileSync(path, content);
  return path;
}

test('a document upload stores the file first, then submits its file id', async (t) => {
  useFixtureKey(t);
  const requests: Array<[string, Headers, unknown]> = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push([String(url), new Headers(init?.headers), init?.body]);
    return String(url).endsWith('/api/v1/files')
      ? Response.json({ result: 'success', code: 201, data: { file_id: 'file_1' } }, { status: 201 })
      : Response.json({ ok: true, batch_id: 'batch-1', files: [], rejected: [] });
  });
  const path = fixtureFile(t, 'report.pdf', '%PDF-bytes');

  const stored = await uploadFile({ path, virtualUserId: 'vu_a' });
  assert.deepEqual(stored, { file_id: 'file_1' });
  await uploadFile({
    path, filename: 'bundle.zip', mimeType: 'application/zip', unpack: true,
    baseUrl: 'https://files.example/root/', apiKey: 'region-key',
  });
  assert.equal((await documentUpload({ fileIds: [stored.file_id], virtualUserId: 'vu_a' })).batch_id, 'batch-1');
  await documentUpload({
    fileIds: ['file_1', 'file_2'], threadId: 't', source: { channel: 'document', workspace_id: 'w' },
    scope: 'team:team_1', mode: 'graph', distill: false, summary: 's', background: 'b',
    createdAt: '2026-12-01T10:00:00+08:00', waitSeconds: 60,
  });
  for (const fileIds of [[], 'file_1', [''], undefined])
    assert.throws(() => documentUpload({ fileIds: fileIds as unknown as string[] }), TypeError);
  assert.throws(() => documentUpload({ fileIds: ['file_1'], waitSeconds: 3601 }), TypeError);

  assert.deepEqual(requests.map(([url]) => url), [
    'https://api.cosens.ai/api/v1/files',
    'https://files.example/root/api/v1/files',
    'https://rsi.cosens.ai/api/memory/document/upload',
    'https://rsi.cosens.ai/api/memory/document/upload',
  ]);
  const [, headers, body] = requests[0];
  assert.equal(headers.get('authorization'), 'Bearer fixture-key');
  assert.equal(headers.get('x-auth-type'), 'api_key');
  assert.equal(headers.get('x-virtual-user-id'), 'vu_a');
  assert.equal(requests[2][1].get('x-virtual-user-id'), 'vu_a');
  assert.equal(headers.get('content-type'), null);
  const form = body as FormData;
  assert.deepEqual([...form.keys()], ['scopeType', 'logicalBucket', 'file']);
  assert.equal(form.get('scopeType'), 'personal');
  assert.equal(form.get('logicalBucket'), 'memory-source');
  const part = form.get('file') as File;
  assert.equal(part.name, 'report.pdf');
  assert.equal(await part.text(), '%PDF-bytes');
  const archive = requests[1][2] as FormData;
  assert.equal(requests[1][1].get('authorization'), 'Bearer region-key');
  assert.equal(archive.get('unpack'), 'true');
  assert.equal(archive.get('filename'), 'bundle.zip');
  assert.equal((archive.get('file') as File).type, 'application/zip');
  assert.deepEqual(JSON.parse(String(requests[2][2])), { file_ids: ['file_1'] });
  assert.deepEqual(JSON.parse(String(requests[3][2])), {
    file_ids: ['file_1', 'file_2'], thread_id: 't', source: { channel: 'document', workspace_id: 'w' },
    scope: 'team:team_1', mode: 'graph', distill: false, summary: 's', background: 'b',
    created_at: '2026-12-01T10:00:00+08:00', wait_seconds: 60,
  });
});

test('file service errors keep their code', async (t) => {
  useFixtureKey(t);
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      { result: 'failed', code: 413, error_code: 'file_size_exceeded', message: 'too large for fixture-key' },
      { status: 413 },
    ),
  );
  await assert.rejects(uploadFile({ path: fixtureFile(t, 'a.txt', 'a') }), {
    name: 'MemoryError',
    status: 413,
    code: 'file_size_exceeded',
    message: 'too large for [REDACTED]',
  });
});

test('a fully rejected upload keeps the reason of every file', async (t) => {
  useFixtureKey(t);
  const rejected = [{
    position: 1, file_id: 'file_1', source_status: 'rejected',
    error: { code: 'FILE_NOT_FOUND', message: 'not found for fixture-key', retryable: false },
  }];
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      { ok: false, error: { code: 'DOCUMENT_UPLOAD_REJECTED', message: 'Every file of the upload is rejected', details: { rejected } } },
      { status: 422 },
    ),
  );
  await assert.rejects(documentUpload({ fileIds: ['file_1'] }), (error: unknown) => {
    assert.ok(error instanceof MemoryError);
    assert.equal(error.code, 'DOCUMENT_UPLOAD_REJECTED');
    assert.deepEqual((error.details?.rejected as typeof rejected)[0].error, {
      code: 'FILE_NOT_FOUND', message: 'not found for [REDACTED]', retryable: false,
    });
    return true;
  });
});

test('error details redact a key that JSON would escape', async (t) => {
  const apiKey = 'fixture"key\\1';
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      { error: { code: 'DOCUMENT_UPLOAD_REJECTED', message: 'rejected',
        details: { [apiKey]: [{ message: `echo ${apiKey}`, retryable: false, position: 1 }] } } },
      { status: 422 },
    ),
  );
  await assert.rejects(documentUpload({ fileIds: ['file_1'], apiKey, baseUrl: 'https://files.example/root' }), (error: unknown) => {
    assert.ok(error instanceof MemoryError);
    assert.deepEqual(error.details, { '[REDACTED]': [{ message: 'echo [REDACTED]', retryable: false, position: 1 }] });
    return true;
  });
});

test('a batch is read by its id and invalid fields are kept', async (t) => {
  useFixtureKey(t);
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    seen.push(`${init?.method} ${url}`);
    return init?.method === 'GET'
      ? Response.json({ ok: true, batch_id: 'batch/1', status: 'running', files: [] })
      : Response.json({ detail: [{ loc: ['body', 'file_ids'], msg: 'repeated fixture-key' }] }, { status: 422 });
  });
  assert.equal((await getDocumentBatch('batch/1')).status, 'running');
  assert.deepEqual(seen, ['GET https://rsi.cosens.ai/api/memory/document/batches/batch%2F1']);
  await assert.rejects(documentUpload({ fileIds: ['file_1', 'file_1'] }), (error: unknown) => {
    assert.ok(error instanceof MemoryError);
    assert.deepEqual(error.details, { errors: [{ loc: ['body', 'file_ids'], msg: 'repeated [REDACTED]' }] });
    return true;
  });
});

test('recall keeps verified procedures separate from original memories', async (t) => {
  useFixtureKey(t);
  const pattern = {
    type: 'experience_pattern', experience_id: 'p', revision: 3, kind: 'failure_pattern',
    status: 'addressed', situation: 'Timeout', action: 'Close handles', root_cause: 'Leak',
    recipes: [{ recipe_id: 'r', version_id: 'v' }],
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [], experiences: [pattern] }));
  const result = await memoryRecall({ query: 'Timeout' });
  assert.deepEqual(result.items, []);
  const version: string | undefined = result.experiences?.[0]?.recipes?.[0]?.version_id;
  assert.equal(version, 'v');
  assert.deepEqual(result.experiences, [pattern]);
});

test('experience batches validate size and mode before sending and preserve virtual-user selection', async (t) => {
  useFixtureKey(t);
  const items = [{
    experience_id: 'a', situation: 'Delivering work', action: 'Verify it',
    pattern: { kind: 'success_pattern', root_cause: 'Verification', event_id: 'e', expected_revision: 0,
      source_ref: 's', outcome: 'observed' },
  }] satisfies Parameters<typeof memoryExperienceBatch>[0]['items'];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://rsi.cosens.ai/api/memory/experiences/batch');
    assert.equal(new Headers(init?.headers).get('X-Virtual-User-Id'), 'vu_demo');
    assert.deepEqual(JSON.parse(String(init?.body)), { items, validate_only: false });
    return Response.json({ items: [{ experience_id: 'a', revision: 1 }] });
  });
  assert.throws(() => memoryExperienceBatch({ items: [], validateOnly: true }), TypeError);
  assert.throws(() => memoryExperienceBatch({ items: Array(7).fill(items[0]), validateOnly: true }), TypeError);
  assert.throws(() => memoryExperienceBatch({ items, validateOnly: '1' as any }), TypeError);
  await memoryExperienceBatch({ items, virtualUserId: 'vu_demo' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('userGet selects Virtual User and excludes private memories by default', async (t) => {
  const { userGet } = await import('../src/index.js');
  useFixtureKey(t);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(String(url)).pathname, '/api/memory/user/get');
    assert.equal(new Headers(init?.headers).get('X-Virtual-User-Id'), 'vu-test');
    assert.deepEqual(JSON.parse(String(init?.body)), { include_private: false });
    return Response.json({ profile: [] });
  });
  assert.deepEqual(await userGet({ virtualUserId: 'vu-test' }), { profile: [] });
});

test('userGet contract keeps identity and explicit service scoped to each call', async (t) => {
  const { userGet } = await import('../src/index.js');
  useFixtureKey(t);
  const seen: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const headers = new Headers(init?.headers);
    seen.push([String(url), headers.get('authorization'), headers.get('x-virtual-user-id'), JSON.parse(String(init?.body))]);
    return Response.json({ profile: [] });
  });
  await userGet({ query: 'work', includePrivate: true, virtualUserId: 'vu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    baseUrl: 'https://region.example/api/memory', apiKey: 'regional-key' });
  await userGet();
  assert.deepEqual(seen, [
    ['https://region.example/api/memory/user/get', 'Bearer regional-key', 'vu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { query: 'work', include_private: true }],
    ['https://rsi.cosens.ai/api/memory/user/get', 'Bearer fixture-key', null, { include_private: false }],
  ]);
  await assert.rejects(userGet({ baseUrl: 'https://region.example/api/memory' }));
  assert.throws(() => userGet({ query: ' ' }));
  assert.throws(() => userGet({ includePrivate: 'false' as any }));
  assert.equal(seen.length, 2);
});

test('userGet propagates gateway failures', async (t) => {
  const { userGet } = await import('../src/index.js');
  useFixtureKey(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { code: 'DENIED', message: 'access denied' } }, { status: 403 }));
  await assert.rejects(userGet(), (error: unknown) => error instanceof MemoryError && error.status === 403 && error.code === 'DENIED');
});

test('one-call document upload preserves regional identity and rejects ambiguous sources', async t => {
  const requests: Array<{url:string; headers:Headers; body:any}> = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({url:String(url), headers:new Headers(init?.headers), body:init?.body});
    return Response.json(String(url).endsWith('/api/v1/files') ? {data:{file_id:'file_1'}} : {batch_id:'batch_1'});
  });
  const path = fixtureFile(t, 'report.txt', 'content');
  for (const region of ['cn','us']) {
    const result = await documentUpload({path, baseUrl:`https://${region}.example/memory`, fileBaseUrl:`https://${region}.example/files`, apiKey:'key', virtualUserId:'vu_1'});
    assert.equal(result.batch_id, 'batch_1');
  }
  await documentUpload({fileId:'existing', baseUrl:'https://cn.example/memory', apiKey:'key'});
  assert.throws(() => documentUpload({path, baseUrl:'https://cn.example/memory', apiKey:'key'}));
  assert.throws(() => documentUpload({path, fileId:'existing'}));
  assert.deepEqual(requests.map(r => r.url), ['https://cn.example/files/api/v1/files','https://cn.example/memory/document/upload','https://us.example/files/api/v1/files','https://us.example/memory/document/upload','https://cn.example/memory/document/upload']);
  for (const request of requests.slice(0,4)) assert.equal(request.headers.get('X-Virtual-User-Id'), 'vu_1');
  assert.deepEqual(JSON.parse(requests[1].body), {file_ids:['file_1']});
  assert.deepEqual(JSON.parse(requests[4].body), {file_ids:['existing']});
});

test('one-call submission failure and abort retain uploaded file and original error', async t => {
  useFixtureKey(t);
  const path = fixtureFile(t, 'report.txt', 'content');
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls++;
    if (String(url).endsWith('/api/v1/files')) return Response.json({data:{file_id:'file_123'}});
    if (calls === 4) controller.abort();
    throw new Error('network timeout');
  });
  await assert.rejects(documentUpload({path}), (error:any) => error instanceof MemoryError && error.fileId === 'file_123' && error.submissionStatus === 'unknown');
  await assert.rejects(documentUpload({path, signal:controller.signal}), (error:any) => error.name === 'AbortError' && error.fileId === 'file_123' && error.submissionStatus === 'unknown');
  assert.equal(calls, 4);
});

test('file upload lost response reports unknown without inventing an id or submitting', async t => {
  useFixtureKey(t);
  const path = fixtureFile(t, 'report.txt', 'content');
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 2) controller.abort();
    throw new Error('lost response');
  });
  await assert.rejects(documentUpload({path}), (error:any) => error instanceof MemoryError && error.uploadStatus === 'unknown' && !('fileId' in error));
  await assert.rejects(documentUpload({path, signal:controller.signal}), (error:any) => error.name === 'AbortError' && error.uploadStatus === 'unknown' && !('fileId' in error));
  assert.equal(calls, 2);
});

test('userGet forwards cancellation and 413 upload has a known outcome', async t => {
  const {userGet} = await import('../src/index.js');
  const controller = new AbortController();
  const original = globalThis.fetch;
  t.after(() => {globalThis.fetch = original;});
  globalThis.fetch = async (_, init) => {
    if (init?.signal?.aborted) throw new DOMException('Cancelled','AbortError');
    return new Response('{}', {status:413});
  };
  controller.abort();
  await assert.rejects(userGet({baseUrl:'https://example.test',apiKey:'key',signal:controller.signal}), {name:'AbortError'});
  await assert.rejects(uploadFile({path:fixtureFile(t,'small.txt','hello'),apiKey:'key',baseUrl:'https://example.test'}), {uploadStatus:'rejected'});
});
