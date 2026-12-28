// OAuth access tokens, Virtual User management and the fetch-only `cosens-sdk/web` entry.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { memoryRecall, documentUpload as nodeDocumentUpload } from '../src/index.js';
import { CloudClient as NodeCloudClient, RSIClient } from '../src/rsi/index.js';
import { TASK_INPUT_FILENAME } from '../src/rsi/models.js';
import {
  CloudClient,
  VirtualUserError,
  createVirtualUser,
  documentUpload,
  getVirtualUser,
  listVirtualUsers,
  memoryRecall as webMemoryRecall,
  memoryExperienceSearch,
  uploadFile,
} from '../src/web.js';

type Call = { url: URL; init: RequestInit; headers: Headers };

function mockFetch(t: TestContext, reply: (call: Call) => Response) {
  const calls: Call[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit = {}) => {
    const call = { url: new URL(String(url)), init, headers: new Headers(init.headers) };
    calls.push(call);
    return reply(call);
  });
  return calls;
}

function withoutApiKey(t: TestContext) {
  const previous = process.env.COSENS_API_KEY;
  delete process.env.COSENS_API_KEY;
  t.after(() => {
    if (previous !== undefined) process.env.COSENS_API_KEY = previous;
  });
}

test('Memory calls send an OAuth access token instead of an API key', async (t) => {
  withoutApiKey(t);
  const calls = mockFetch(t, () => Response.json({ items: [] }));
  await memoryRecall({ query: 'q', accessToken: 'oauth-token', virtualUserId: 'vu_1' });
  await webMemoryRecall({ query: 'q', accessToken: 'oauth-token', baseUrl: 'https://memory.example/api' });
  assert.equal(calls[0].url.origin + calls[0].url.pathname, 'https://rsi.cosens.ai/api/memory/recall');
  for (const { headers } of calls) {
    assert.equal(headers.get('Authorization'), 'Bearer oauth-token');
    assert.equal(headers.get('X-Auth-Type'), 'mcp_access_token');
  }
  assert.equal(calls[0].headers.get('X-Virtual-User-Id'), 'vu_1');
  assert.equal(calls[0].headers.get('X-CoSens-Auth-Type'), null);
  assert.equal(calls[1].url.href, 'https://memory.example/api/recall');
  assert.equal(calls[1].headers.get('X-CoSens-Auth-Type'), 'mcp_access_token');
});

test('an access token excludes an API key and is never read from the environment', async (t) => {
  withoutApiKey(t);
  mockFetch(t, () => assert.fail('no request expected'));
  await assert.rejects(memoryRecall({ query: 'q', accessToken: 'a', apiKey: 'b', baseUrl: 'https://x.example' }), /not both/);
  await assert.rejects(memoryRecall({ query: 'q', accessToken: 'bad token' }), /bare OAuth access token/);
  await assert.rejects(memoryRecall({ query: 'q' }), /COSENS_API_KEY/);
  assert.throws(() => new NodeCloudClient({ api_key: 'a', access_token: 'b' }), /not both/);
  assert.throws(() => new CloudClient({ access_token: 'bad\ntoken' }), /bare OAuth access token/);
});

test('the cloud RSIClient forwards the access token', async (t) => {
  withoutApiKey(t);
  const calls = mockFetch(t, () => Response.json({ execution_id: 'ex_1' }));
  await new RSIClient({ mode: 'cloud', access_token: 'tok', region: 'US', virtualUserId: 'vu_1' }).execution_get('ex_1');
  assert.equal(calls[0].url.href, 'https://rsi.cosens.ai/api/rsi/executions/ex_1');
  assert.equal(calls[0].headers.get('Authorization'), 'Bearer tok');
  assert.equal(calls[0].headers.get('X-Auth-Type'), 'mcp_access_token');
  assert.equal(calls[0].headers.get('X-Virtual-User-Id'), 'vu_1');
});

test('a failed request does not echo the access token', async (t) => {
  mockFetch(t, () => Response.json({ error: { message: 'token oauth-secret rejected' } }, { status: 401 }));
  await assert.rejects(memoryRecall({ query: 'q', accessToken: 'oauth-secret' }), (error: Error) => {
    assert.doesNotMatch(error.message, /oauth-secret/);
    return true;
  });
});

test('uploads take a Blob and the access token reaches both services', async (t) => {
  withoutApiKey(t);
  const calls = mockFetch(t, ({ url }) => url.pathname === '/api/v1/files'
    ? Response.json({ data: { file_id: 'file_1' } })
    : Response.json({ batch_id: 'batch_1', files: [] }));
  const stored = await uploadFile({ file: new Blob(['hello']), filename: 'a.txt', accessToken: 'tok' });
  assert.equal(stored.file_id, 'file_1');
  const form = calls[0].init.body as FormData;
  assert.equal((form.get('file') as File).name, 'a.txt');
  assert.equal(await (form.get('file') as File).text(), 'hello');
  await documentUpload({ file: new File(['x'], 'b.md'), accessToken: 'tok', virtualUserId: 'vu_1' });
  await nodeDocumentUpload({ file: new File(['x'], 'c.md'), accessToken: 'tok' });
  assert.deepEqual(calls.map(({ url }) => url.origin + url.pathname), [
    'https://api.cosens.ai/api/v1/files',
    'https://api.cosens.ai/api/v1/files',
    'https://rsi.cosens.ai/api/memory/document/upload',
    'https://api.cosens.ai/api/v1/files',
    'https://rsi.cosens.ai/api/memory/document/upload',
  ]);
  for (const { headers } of calls) {
    assert.equal(headers.get('Authorization'), 'Bearer tok');
    assert.equal(headers.get('X-Auth-Type'), 'mcp_access_token');
  }
  assert.equal(calls[2].headers.get('X-Virtual-User-Id'), 'vu_1');
  await assert.rejects(uploadFile({ file: new Blob(['x']), accessToken: 'tok' }), /filename is required/);
});

const envelope = (data: unknown, error: unknown = null) => ({ requestId: 'req-1', timestamp: 1, data, error });
const vu = { vuId: 'vu_1', name: 'Demo', ownerAccountId: 'acct', role: 'owner', createdAt: 't', updatedAt: 't' };

test('Virtual Users are created, listed and read with the access token', async (t) => {
  const calls = mockFetch(t, ({ init }) => Response.json(envelope(init.method === 'POST' ? vu : init.method === 'GET' && calls.length === 2 ? [vu] : vu)));
  assert.deepEqual(await createVirtualUser({ name: '  Demo  ', accessToken: 'tok' }), vu);
  assert.deepEqual(await listVirtualUsers({ accessToken: 'tok' }), [vu]);
  assert.deepEqual(await getVirtualUser('vu_1', { accessToken: 'tok', baseUrl: 'https://accounts.example' }), vu);
  assert.deepEqual(await getVirtualUser('vu_1', { accessToken: 'tok', baseUrl: 'https://accounts.example/api/v1/' }), vu);
  assert.deepEqual(calls.map(({ init, url }) => `${init.method} ${url.href}`), [
    'POST https://api.cosens.ai/api/v1/virtual-users',
    'GET https://api.cosens.ai/api/v1/virtual-users',
    'GET https://accounts.example/api/v1/virtual-users/vu_1',
    'GET https://accounts.example/api/v1/virtual-users/vu_1',
  ]);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { name: 'Demo' });
  for (const { headers, init } of calls) {
    assert.equal(headers.get('Authorization'), 'Bearer tok');
    assert.equal(headers.get('X-Auth-Type'), null);
    assert.equal(init.redirect, 'manual');
  }
});

test('Virtual User errors carry status, code and request ID, never the token', async (t) => {
  mockFetch(t, () => Response.json(envelope(null, { code: 'token_invalid', message: 'bad tok-secret' }), { status: 401 }));
  await assert.rejects(listVirtualUsers({ accessToken: 'tok-secret' }), (error: unknown) => {
    assert.ok(error instanceof VirtualUserError);
    assert.equal(error.status, 401);
    assert.equal(error.code, 'token_invalid');
    assert.equal(error.requestId, 'req-1');
    assert.doesNotMatch(error.message, /tok-secret/);
    return true;
  });
  await assert.rejects(createVirtualUser({ name: ' ', accessToken: 'tok' }), /name must be/);
  await assert.rejects(createVirtualUser({ name: 'x'.repeat(161), accessToken: 'tok' }), /name must be/);
  await assert.rejects(listVirtualUsers({ accessToken: '' }), /does not take API keys/);
  await assert.rejects(getVirtualUser('..', { accessToken: 'tok' }), /safe path segment/);
});

test('a Virtual User redirect is not followed', async (t) => {
  mockFetch(t, () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example' } }));
  await assert.rejects(listVirtualUsers({ accessToken: 'tok' }), (error: unknown) =>
    error instanceof VirtualUserError && error.status === 302);
});

test('web experience search passes OAuth and cancellation outside the payload', async (t) => {
  const calls = mockFetch(t, () => Response.json({ items: [] }));
  const controller = new AbortController();
  await memoryExperienceSearch({ query: 'memo', accessToken: 'tok', signal: controller.signal });
  assert.equal(calls[0].headers.get('Authorization'), 'Bearer tok');
  assert.equal(calls[0].headers.get('X-Auth-Type'), 'mcp_access_token');
  controller.abort();
  assert.equal(calls[0].init.signal?.aborted, true);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { query: 'memo', limit: 10 });
});

test('web learning sends episode references and JSON verification targets', async (t) => {
  const calls = mockFetch(t, () => Response.json({ execution_id: 'ex_1' }));
  const cloud = new CloudClient({ access_token: 'tok', region: 'US' });
  const evidence = {
    context: { name: 'context.md', content: 'Export JSON' },
    files: [{ name: 'ref.json', content: '{}', role: 'artifact', verify_json_as: 'result.json' }],
    episode_uuids: ['episode-1'],
  };
  await cloud.execution_create({ idempotency_key: 'run-1', evidence });
  const body = JSON.parse(String(calls[0].init.body));
  assert.deepEqual(body.episode_uuids, evidence.episode_uuids);
  assert.equal(body.files[0].verify_json_as, 'result.json');
  await assert.rejects(cloud.execution_append_evidence('ex_1', evidence), /episode_uuids/);
  assert.equal(calls.length, 1);
});

test('the web CloudClient sends content materials with the access token', async (t) => {
  const calls = mockFetch(t, () => Response.json({ execution_id: 'ex_1' }));
  const cloud = new CloudClient({ access_token: 'tok', region: 'US' });
  await cloud.execution_create({
    idempotency_key: 'run-1',
    evidence: {
      context: { name: 'context.md', content: 'Write a memo.' },
      files: [
        { name: 'notes.txt', content: new TextEncoder().encode('plain'), role: 'reference' },
        { name: 'image.bin', content: new Uint8Array([0xff, 0xfe, 0x00]), role: 'reference' },
      ],
      input_text: 'Use the notes.',
    },
    recipe_reference: { name: 'recipe.md', content: '# Recipe', recipe_id: 'r1' },
  });
  const [call] = calls;
  assert.equal(call.url.href, 'https://rsi.cosens.ai/api/rsi/executions');
  assert.equal(call.headers.get('Authorization'), 'Bearer tok');
  assert.equal(call.headers.get('X-Auth-Type'), 'mcp_access_token');
  const body = JSON.parse(String(call.init.body));
  assert.deepEqual(body.context, { name: 'context.md', content: 'Write a memo.', encoding: 'utf-8' });
  assert.deepEqual(body.files.map((f: { name: string; encoding: string; role: string }) => [f.name, f.encoding, f.role]), [
    ['notes.txt', 'utf-8', 'reference'],
    ['image.bin', 'base64', 'reference'],
    ['recipe.md', 'utf-8', 'recipe'],
    [TASK_INPUT_FILENAME, 'utf-8', 'input'],
  ]);
  assert.equal(body.files[1].content, btoa(String.fromCharCode(0xff, 0xfe, 0x00)));
  assert.equal(body.files[2].recipe_id, 'r1');
  await assert.rejects(cloud.execution_create({
    idempotency_key: 'k', evidence: { context: { name: 'a/b.md', content: 'x' }, files: [] },
  }), /path separators/);
});

test('the web CloudClient uploads a Recipe ZIP from bytes', async (t) => {
  const calls = mockFetch(t, () => Response.json({ recipe_id: 'r1', version: 1 }));
  const cloud = new CloudClient({ access_token: 'tok', region: 'US' });
  await cloud.recipes_upsert({ file: new Blob([new Uint8Array([0x50, 0x4b])]), filename: 'recipe.zip' }, { recipe_id: 'r1' });
  const form = calls[0].init.body as FormData;
  assert.equal(calls[0].url.pathname, '/api/rsi/recipes_upsert');
  assert.equal((form.get('file') as File).name, 'recipe.zip');
  assert.equal((form.get('file') as File).type, 'application/zip');
  assert.equal(form.get('recipe_id'), 'r1');
  await assert.rejects(cloud.recipes_upsert({ file: new Blob([]), filename: 'r.zip' }), /nonempty/);
});

test('cosens-sdk/web imports no Node built-ins', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const seen = new Set<string>();
  const external = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    // Scan the emitted JavaScript: type-only imports are erased there.
    const text = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    for (const match of text.matchAll(/(?:\bfrom\s*|^import\s*|\bimport\(\s*)['"]([^'"]+)['"]/gm)) {
      const spec = match[1];
      if (spec.startsWith('.')) walk(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
      else external.add(spec);
    }
    assert.doesNotMatch(text, /\bBuffer\.|\bprocess\.env\b|\brequire\(/, file);
  };
  walk(join(src, 'web.ts'));
  assert.deepEqual([...external], ['zod']);
});

test('review fixes: code-point name length, web recipe_version_id, consistent messages, no internal exports', async (t) => {
  const calls = mockFetch(t, () => Response.json(envelope(vu)));
  await createVirtualUser({ name: '😀'.repeat(160), accessToken: 'tok' });
  assert.equal(calls.length, 1);
  await assert.rejects(createVirtualUser({ name: '😀'.repeat(161), accessToken: 'tok' }), /name must be/);
  const cloud = new CloudClient({ access_token: 'tok', region: 'US' });
  await assert.rejects(cloud.execution_create({
    idempotency_key: 'k',
    evidence: { context: { name: 'c.md', content: 'x' }, files: [] },
    recipe_reference: { name: 'r.md', content: 'x', recipe_id: 'r1', recipe_version_id: 'v1' } as never,
  }), /recipe_version_id requires local mode/);
  assert.throws(() => nodeDocumentUpload({ file: new File(['x'], 'a.md'), fileIds: ['f'] }), /fileIds, fileId, path or file/);
  const memory = await import('../src/memory.js');
  for (const name of ['uploadFrom', 'documentUploadFrom', 'blobSource']) assert.ok(!(name in memory), name);
});

test('failures carry a code: timeout, network_error, invalid_response', async (t) => {
  const timeout = () => { throw new DOMException('The operation timed out.', 'TimeoutError'); };
  const down = () => { throw new TypeError('fetch failed'); };
  let reply: (call: Call) => Response = timeout;
  mockFetch(t, (call) => reply(call));
  await assert.rejects(webMemoryRecall({ query: 'q', accessToken: 'tok-123456' }), { name: 'MemoryError', code: 'timeout', message: /timed out/ });
  reply = down;
  await assert.rejects(webMemoryRecall({ query: 'q', accessToken: 'tok-123456' }), { name: 'MemoryError', code: 'network_error' });
  await assert.rejects(listVirtualUsers({ accessToken: 'tok-123456' }), { name: 'VirtualUserError', code: 'network_error' });
  reply = timeout;
  await assert.rejects(listVirtualUsers({ accessToken: 'tok-123456' }), { name: 'VirtualUserError', code: 'timeout' });
  await assert.rejects(new CloudClient({ access_token: 'tok-123456', region: 'US' }).execution_get('run'), { name: 'RSIError', code: 'timeout' });
  reply = () => new Response('not json', { status: 200 });
  await assert.rejects(webMemoryRecall({ query: 'q', accessToken: 'tok-123456' }), { code: 'invalid_response' });
  await assert.rejects(listVirtualUsers({ accessToken: 'tok-123456' }), { code: 'invalid_response' });
  reply = () => Response.json({ requestId: 'r', data: { vuId: 'vu_1' }, error: null });
  await assert.rejects(listVirtualUsers({ accessToken: 'tok-123456' }), { code: 'invalid_response' });
  reply = () => Response.json({ requestId: 'r', data: [{ name: 'no id' }], error: null });
  await assert.rejects(listVirtualUsers({ accessToken: 'tok-123456' }), { code: 'invalid_response' });
  reply = () => Response.json({ recipes: [] });
  await assert.rejects(new CloudClient({ access_token: 'tok-123456', region: 'US' }).recipe_list(), { name: 'RSIError', code: 'invalid_response' });
});

test('plain HTTP is accepted only for a service on this machine', async (t) => {
  const calls = mockFetch(t, () => Response.json({ requestId: 'r', data: [], error: null }));
  for (const baseUrl of ['http://localhost:8080', 'http://127.0.0.1:9000/api', 'http://[::1]:7000']) {
    await listVirtualUsers({ accessToken: 'tok-123456', baseUrl });
    assert.equal(calls.at(-1)!.url.protocol, 'http:');
  }
  calls.length = 0;
  for (const baseUrl of ['http://api.example.com', 'http://localhost.example.com', 'http://10.0.0.1']) {
    await assert.rejects(listVirtualUsers({ accessToken: 'tok-123456', baseUrl }), /HTTPS/);
    await assert.rejects(webMemoryRecall({ query: 'q', accessToken: 'tok-123456', baseUrl }), /HTTPS/);
  }
  assert.equal(calls.length, 0);
});

test('a file service reply without a file_id is invalid_response', async (t) => {
  mockFetch(t, () => Response.json({ data: {} }));
  await assert.rejects(
    uploadFile({ file: new Blob(['x']), filename: 'a.txt', accessToken: 'tok-123456' }),
    { name: 'MemoryError', code: 'invalid_response', uploadStatus: 'unknown' },
  );
});
