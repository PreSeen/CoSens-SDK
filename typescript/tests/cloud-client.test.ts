import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { strToU8, zipSync } from 'fflate';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { MAX_RECIPE_ZIP_BYTES } from '../src/rsi/cloud.js';
import { CloudClient, RSIClient, RSIError } from '../src/rsi/index.js';
import { uploadLocalRecipe } from '../src/rsi/local-recipe-upload.js';
import { Store } from '../src/rsi/store.js';
import { buildRecipePackage, readPublishedRecipe, readRecipePackage } from '../src/rsi/recipe-package.js';
import type { Execution, Recipe } from '../src/rsi/models.js';
import { seedRecipe } from './recipe-fixtures.js';

type Seen = {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: any;
};

function setTestEnv(t: TestContext, key: string, value: string | undefined) {
  const prior = process.env[key];
  t.after(() => {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  });
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function withService(
  replies: Record<string, [number, unknown]>,
  run: (base_url: string, seen: Seen[]) => Promise<void>,
) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', async () => {
      const content = Buffer.concat(chunks);
      const contentType = request.headers['content-type'] ?? '';
      const body = contentType.startsWith('multipart/form-data')
        ? await new Response(new Uint8Array(content), { headers: { 'content-type': contentType } }).formData()
        : content.length ? JSON.parse(content.toString('utf8')) : undefined;
      seen.push({
        method: request.method!,
        url: request.url!,
        headers: request.headers,
        body,
      });
      const path = request.url!.split('?')[0];
      const [status, payload] = replies[`${request.method} ${path}`] ?? [
        200,
        { ok: true },
      ];
      response.statusCode = status;
      if (payload instanceof Uint8Array) {
        response.setHeader('content-type', 'application/zip');
        response.end(payload);
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(payload));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const priorBaseUrl = process.env.COSENS_RSI_BASE_URL;
  process.env.COSENS_RSI_BASE_URL = baseUrl;
  try {
    await run(baseUrl, seen);
  } finally {
    if (priorBaseUrl === undefined) delete process.env.COSENS_RSI_BASE_URL;
    else process.env.COSENS_RSI_BASE_URL = priorBaseUrl;
    server.close();
  }
}

test('new RSIClient() is cloud; data_dir selects local', (t) => {
  setTestEnv(t, 'COSENS_API_KEY', 'k');
  setTestEnv(t, 'COSENS_RSI_BASE_URL', undefined);
  assert.throws(() => new RSIClient(), /region.*COSENS_RSI_BASE_URL/);
  process.env.COSENS_RSI_BASE_URL = 'https://gateway.example';
  const dir = mkdtempSync(join(tmpdir(), 'rsi-mode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(new RSIClient().mode, 'cloud');
  delete process.env.COSENS_RSI_BASE_URL;
  const local = new RSIClient({ data_dir: dir, config: null });
  assert.equal(local.mode, 'local');
  local.close();
  for (const region of ['CN', 'CN-dev', 'US', 'US-dev'] as const) {
    const regional = new RSIClient({ data_dir: dir, region });
    assert.equal(regional.mode, 'local');
    regional.close();
  }
  assert.throws(() => new RSIClient({
    data_dir: dir, region: 'cn-dev', config: { rsi_base_url: 'https://gateway.example' },
  } as never), /region must be CN, CN-dev, US or US-dev/);
  const uploadOnly = new RSIClient({ data_dir: dir, config: { headers: { 'X-Test-Auth': 'fixture' } } });
  assert.equal(uploadOnly.mode, 'local');
  uploadOnly.close();
  assert.throws(() => new RSIClient({
    data_dir: dir, config: { headers: {}, auto_start: false },
  } as never), /auto_start/);
  delete process.env.COSENS_API_KEY;
  assert.throws(() => new RSIClient(), /COSENS_API_KEY/);
  const connection = { model_id: 'fixture', api_key: 'fixture-key', base_url: 'http://localhost:9/v1' };
  for (const field of Object.keys(connection)) {
    const partial = Object.fromEntries(Object.entries(connection).filter(([name]) => name !== field));
    assert.throws(() => new RSIClient({ data_dir: dir, ...partial } as never), new RegExp(field));
  }
});

test('cloud RSI selects a regional gateway or normalizes its configured address to /api/rsi', async (t) => {
  setTestEnv(t, 'COSENS_RSI_BASE_URL', undefined);
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    seen.push(url.href);
    return Response.json({});
  });
  assert.throws(() => new CloudClient({ api_key: 'fixture' }), /region.*COSENS_RSI_BASE_URL/);
  await new RSIClient({ mode: 'cloud', api_key: 'fixture', region: 'CN' }).execution_get('run');
  process.env.COSENS_RSI_BASE_URL = 'https://unused.example/';
  await new CloudClient({ api_key: 'fixture', region: 'CN-dev' }).execution_get('run');
  await new CloudClient({ api_key: 'fixture', region: 'US' }).execution_get('run');
  await new CloudClient({ api_key: 'fixture', region: 'US-dev' }).execution_get('run');
  for (const path of ['', '/api/rsi', '/api', '/v1', '/api/v1', '/api/rsi/v1']) {
    process.env.COSENS_RSI_BASE_URL = `https://stage.example/mounted${path}/`;
    await new CloudClient({ api_key: 'fixture' }).execution_get('run');
  }
  process.env.COSENS_RSI_BASE_URL = 'https://direct.example';
  await new CloudClient({ api_key: 'fixture' }).request('GET', '/recipes/recipe_1');
  await new CloudClient({ api_key: 'fixture' }).request('GET', '/api/rsi/recipes/recipe_2');
  await new CloudClient({ api_key: 'fixture' }).request('GET', '/v1/recipes/recipe_3');
  for (const region of ['EU', 'cn', 'cn-dev', 'CN-DEV', 'toString', null]) {
    assert.throws(() => new CloudClient({ api_key: 'fixture', region: region as never }), /region must be CN, CN-dev, US or US-dev/);
  }
  const removed = { api_key: 'fixture', base_url: 'https://removed.example' };
  assert.throws(() => new CloudClient(removed), /base_url.*region/);
  assert.throws(() => new RSIClient({ mode: 'cloud', ...removed }), /base_url.*region/);
  for (const marker of ['?', '#']) {
    process.env.COSENS_RSI_BASE_URL = `https://stage.example/api${marker}`;
    assert.throws(() => new CloudClient({ api_key: 'fixture' }), /COSENS_RSI_BASE_URL/);
  }
  assert.deepEqual(seen, [
    'https://friday-rsi-cn.stardust-ai.com/api/rsi/executions/run',
    'https://friday-memeory-dev.rosettalab.top/api/rsi/executions/run',
    'https://rsi.cosens.ai/api/rsi/executions/run',
    'https://rsi-dev.cosens.ai/api/rsi/executions/run',
    ...Array<string>(2).fill('https://stage.example/mounted/api/rsi/executions/run'),
    'https://stage.example/mounted/api/api/rsi/executions/run',
    'https://stage.example/mounted/v1/api/rsi/executions/run',
    'https://stage.example/mounted/api/v1/api/rsi/executions/run',
    'https://stage.example/mounted/api/rsi/v1/api/rsi/executions/run',
    'https://direct.example/api/rsi/recipes/recipe_1',
    'https://direct.example/api/rsi/recipes/recipe_2',
    'https://direct.example/api/rsi/v1/recipes/recipe_3',
  ]);
});

test('cloud create uploads only the named files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-cloud-'));
  writeFileSync(join(dir, 'context.txt'), '[user] weekly report');
  writeFileSync(join(dir, 'sales.csv'), 'region,amount\n');
  writeFileSync(join(dir, 'chart.png'), Buffer.from([0x89, 0x50, 0x00, 0xff]));
  writeFileSync(join(dir, 'RECIPE.md'), 'Group sales by region.');
  writeFileSync(join(dir, 'unrelated.txt'), 'stays local');
  await withService({}, async (_baseUrl, seen) => {
    const client = new RSIClient({ mode: 'cloud', api_key: 'k' });
    await client.execution_create({
      evidence: {
        context_path: join(dir, 'context.txt'),
        files: [
          { path: join(dir, 'sales.csv'), role: 'input' },
          { path: join(dir, 'chart.png'), role: 'artifact' },
        ],
      },
      idempotency_key: 'delivery-1',
      recipe_reference: { path: join(dir, 'RECIPE.md'), recipe_id: 'recipe_1' },
    });
    const [request] = seen;
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/api/rsi/executions');
    assert.equal(request.headers.authorization, 'Bearer k');
    assert.match(String(request.headers['user-agent']), /^cosens-typescript\//);
    assert.deepEqual(request.body.context, {
      name: 'context.txt',
      content: '[user] weekly report',
      encoding: 'utf-8',
    });
    assert.deepEqual(
      request.body.files.map((file: { name: string }) => file.name),
      ['sales.csv', 'chart.png', 'RECIPE.md'],
    );
    assert.equal(request.body.files[1].encoding, 'base64');
    assert.deepEqual(request.body.files[2], {
      name: 'RECIPE.md',
      content: 'Group sales by region.',
      encoding: 'utf-8',
      role: 'recipe',
      recipe_id: 'recipe_1',
    });
    assert.equal('recipe_reference' in request.body, false);
    assert.equal(JSON.stringify(request.body).includes('stays local'), false);
  });
});

test('cloud create uploads user text as a replay input', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-cloud-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inputText = '按原顺序写入 todo.md：\n确认本周销售额\n核对退款金额\n发送周报\n';
  const context = `[user] ${inputText}[assistant] Finished todo.md`;
  const contextPath = join(dir, 'context.txt');
  const artifactPath = join(dir, 'todo.md');
  writeFileSync(contextPath, context);
  writeFileSync(artifactPath, 'delivered output');

  await withService({}, async (_baseUrl, seen) => {
    const client = new RSIClient({ mode: 'cloud', api_key: 'k' });
    await client.execution_create({
      evidence: {
        context_path: contextPath,
        files: [{ path: artifactPath, role: 'artifact' }],
        input_text: inputText,
      },
      idempotency_key: 'chat-delivery',
      clarification_mode: 'unattended',
    });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].body, {
      idempotency_key: 'chat-delivery',
      clarification_mode: 'unattended',
      context: { name: 'context.txt', content: context, encoding: 'utf-8' },
      files: [
        { name: 'todo.md', content: 'delivered output', encoding: 'utf-8', role: 'artifact' },
        { name: 'task-input.txt', content: inputText, encoding: 'utf-8', role: 'input' },
      ],
    });
  });
});

test('cloud reads map to routes and errors keep their codes', async () => {
  const rubrics = { id: 'rubrics_1', selected_version: { id: 'rubrics_version_1' } };
  await withService(
    {
      'GET /api/rsi/recipes/r1/versions/v1/rubrics': [200, rubrics],
      'GET /api/rsi/executions/missing': [
        404,
        { error: { code: 'not_found', message: 'not found' } },
      ],
    },
    async (_baseUrl, seen) => {
      const client = new RSIClient({ mode: 'cloud', api_key: 'k' });
      await client.execution_list({ execution_ids: ['a', 'b'] });
      await client.recipe_get('r1', 'active');
      assert.deepEqual(await client.rubrics_get('r1', 'v1'), rubrics);
      assert.equal('rubrics_list' in client, false);
      assert.equal('rubrics_list' in CloudClient.prototype, false);
      await client.recipe_version_set_archived('r1', {
        version_id: 'v1',
        archived: true,
      });
      await client.recipe_set_archived('r1', { archived: true });
      assert.deepEqual(
        seen.map((s) => `${s.method} ${s.url}`),
        [
          'GET /api/rsi/executions?execution_ids=a%2Cb',
          'GET /api/rsi/recipes/r1?version=active',
          'GET /api/rsi/recipes/r1/versions/v1/rubrics',
          'PUT /api/rsi/recipes/r1/versions/v1/archived',
          'PUT /api/rsi/recipes/r1/archived',
        ],
      );
      assert.deepEqual(await client.recover(), { started: 0 });
      assert.deepEqual(await client.recover({ recipe_id: 'recipe_1' }), { started: 0 });
      await assert.rejects(
        client.recover({ recipe_id: 'recipe_1', retry_key: 'click-1' }),
        { code: 'invalid_state' },
      );
      await assert.rejects(
        client.execution_get('missing'),
        (error: unknown) =>
          error instanceof RSIError &&
          error.code === 'not_found' &&
          error.status === 404,
      );
    },
  );
});

test('virtual user selection is isolated per cloud client', async (t) => {
  const seen: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    seen.push(new Headers(init?.headers).get('x-virtual-user-id'));
    return Response.json({});
  });
  const options = { mode: 'cloud', api_key: 'k', region: 'US' } as const;
  const a = new RSIClient({ ...options, virtualUserId: 'vu_a' });
  const b = new RSIClient({ ...options, virtualUserId: 'vu_b' });
  const ordinary = new RSIClient(options);
  await Promise.all([a.execution_get('a'), b.execution_get('b'), ordinary.execution_get('c')]);
  assert.deepEqual(seen, ['vu_a', 'vu_b', null]);
  assert.throws(() => new RSIClient({ data_dir: '/tmp/nope', config: null, virtualUserId: 'vu_a' } as never));
});

test('virtual_user_id is rejected before any request; only virtualUserId sets the header', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const snake = { name: 'TypeError', message: /virtual_user_id is not an option; use virtualUserId/ };
  for (const options of [
    { virtual_user_id: 'vu_a' },
    { virtual_user_id: '' },
    { virtual_user_id: undefined },
    { virtualUserId: 'vu_b', virtual_user_id: 'vu_b' },
    { virtualUserId: 'vu_b', virtual_user_id: 'vu_c' },
  ])
    assert.throws(() => new RSIClient({ mode: 'cloud', api_key: 'k', ...options } as never), snake);
  for (const bad of ['', 'vu a', 'vu\n', 7])
    assert.throws(
      () => new RSIClient({ mode: 'cloud', api_key: 'k', virtualUserId: bad as never }),
      { name: 'TypeError', message: /virtualUserId must be a nonempty header value/ },
    );
  assert.equal(fetch.mock.callCount(), 0);
  assert.throws(() => new RSIClient({ data_dir: '/tmp/nope', config: null, virtual_user_id: 'vu_a' } as never));
});

test('cloud clients expose ZIP upsert without Markdown insert or local Task upload', async () => {
  await withService({}, async (_baseUrl, seen) => {
    const client = new RSIClient({ mode: 'cloud', api_key: 'k' });
    const cloud = new CloudClient({ api_key: 'k' });
    assert.equal('recipe_insert' in client, false);
    assert.equal('recipe_insert' in cloud, false);
    await assert.rejects(client.recipes_upsert({ task_id: 'execution_local' }), /requires a ZIP path/);
    for (const options of [{ task_id: 'execution_local' }, { local_recipe_id: 'recipe_local' }]) {
      await assert.rejects(client.recipes_upsert('unused.zip', options as never), /accepts only recipe_id/);
      await assert.rejects(cloud.recipes_upsert('unused.zip', options as never), /accepts only recipe_id/);
    }
    assert.equal(seen.length, 0);
  });
});

test('cloud timeout is in seconds and must be positive', async (t) => {
  assert.throws(
    () => new RSIClient({ mode: 'cloud', api_key: 'k', timeout: 0 }),
    /timeout must be a positive number of seconds/,
  );
  const server = createServer(() => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  setTestEnv(t, 'COSENS_RSI_BASE_URL', `http://127.0.0.1:${port}`);
  try {
    const client = new RSIClient({
      mode: 'cloud',
      api_key: 'k',
      timeout: 0.2,
    });
    await assert.rejects(client.execution_get('slow'), {
      code: 'timeout',
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('cloud requests refuse redirects without redirect: error, which Cloudflare Workers reject', async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(302, { Location: 'https://example.com/elsewhere' }).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  setTestEnv(t, 'COSENS_RSI_BASE_URL', `http://127.0.0.1:${port}`);
  const realFetch = globalThis.fetch;
  const modes: unknown[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    modes.push(init?.redirect);
    if (init?.redirect === 'error') throw new TypeError("Invalid redirect value, must be one of 'follow' or 'manual'");
    return realFetch(input, init);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const client = new RSIClient({ mode: 'cloud', api_key: 'k' });
  await assert.rejects(client.execution_get('moved'), (error: unknown) => {
    assert.ok(error instanceof RSIError);
    assert.equal(error.code, 'redirect_not_followed');
    assert.equal(error.status, 302);
    return true;
  });
  assert.deepEqual(modes, ['manual']);
});

test('cloud recipes_upsert uploads ZIP bytes from a local path and file URI', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-cloud-zip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'weekly report.zip');
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe]);
  writeFileSync(path, zip);
  const reply = { recipe_id: 'recipe_1', recipe_version_id: 'version_1' };
  const materialId = `material_${'0'.repeat(32)}`;
  const criterion = { id: 'output', description: 'Write the output', source: 'task' as const, required: true };
  await withService({ 'POST /api/rsi/recipes_upsert': [200, reply] }, async (_baseUrl, seen) => {
    const client = new RSIClient({ mode: 'cloud', api_key: 'k' });
    await assert.rejects(client.recipes_upsert(path, {
      recipe_id: 'recipe_1', expected_latest_version_id: 'version_0',
    } as never), /accepts only recipe_id, idempotency_key and rubrics/);
    assert.deepEqual(await client.recipes_upsert(path), reply);
    assert.deepEqual(await client.recipes_upsert(pathToFileURL(path).href, {
      recipe_id: 'recipe_1', idempotency_key: 'update-1',
      rubrics: { criteria: [{ ...criterion, evidence: [{ material_id: materialId, locator: `${materialId}/private.txt` }] }] },
    }), reply);

    assert.equal(seen.length, 2);
    for (const request of seen) {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/api/rsi/recipes_upsert');
      assert.equal(request.headers.authorization, 'Bearer k');
      assert.match(String(request.headers['content-type']), /^multipart\/form-data; boundary=/);
      const file = request.body.get('file') as File;
      assert.equal(file.name, 'weekly report.zip');
      assert.equal(file.type, 'application/zip');
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), zip);
    }
    assert.equal(seen[0].body.get('recipe_id'), null);
    assert.equal(seen[0].body.get('expected_latest_version_id'), null);
    assert.equal(seen[0].body.get('rubrics'), null);
    assert.equal(seen[0].headers['idempotency-key'], undefined);
    assert.equal(seen[1].body.get('recipe_id'), 'recipe_1');
    assert.equal(seen[1].body.get('expected_latest_version_id'), null);
    assert.deepEqual(JSON.parse(seen[1].body.get('rubrics')), { criteria: [criterion], pass_threshold: 0.8 });
    assert.equal(seen[1].headers['idempotency-key'], 'update-1');
  });
});

test('cloud recipe_download returns the signed URL without fetching it', async () => {
  await withService({}, async (storageBase, storageRequests) => {
    const signedUrl = new URL('/signed-recipe.zip?signature=a%2Bb%2Fc', storageBase).href;
    await withService({
      'POST /api/rsi/recipes/recipe_1/versions/version_1/download-url': [200, { url: signedUrl }],
      'POST /api/rsi/recipes/recipe_1/versions/version_other/download-url': [
        404, { error: { code: 'not_found', message: 'missing version' } },
      ],
    }, async (_baseUrl, seen) => {
      const client = new CloudClient({}, new Headers({
        Authorization: 'Bearer k', Cookie: 'session=fixture',
        'X-Auth-Type': 'api_key', 'X-Virtual-User-Id': 'vu_fixture', 'Idempotency-Key': 'fixture',
      }));
      assert.equal(await client.recipe_download('recipe_1', 'version_1'), signedUrl);
      await assert.rejects(client.recipe_download('recipe_1', 'version_other'), {
        code: 'not_found', status: 404,
      });
      assert.deepEqual(seen.map(({ method, url }) => `${method} ${url}`), [
        'POST /api/rsi/recipes/recipe_1/versions/version_1/download-url',
        'POST /api/rsi/recipes/recipe_1/versions/version_other/download-url',
      ]);
      assert.equal(seen[0].headers.authorization, 'Bearer k');
      assert.equal(seen[0].headers.cookie, 'session=fixture');
      assert.deepEqual(storageRequests, []);
    });
  });
});

test('cloud recipe_download validates signed URLs', async (t) => {
  let signedUrl = 'https://storage.example/signed-recipe.zip?signature=fixture';
  const fetch = t.mock.method(globalThis, 'fetch', async (url: URL) => {
    assert.equal(url.host, 'gateway.example');
    return Response.json({ url: signedUrl });
  });
  setTestEnv(t, 'COSENS_RSI_BASE_URL', 'https://gateway.example');
  const client = new RSIClient({ mode: 'cloud', api_key: 'k' });
  assert.equal(await client.recipe_download('recipe_1', 'version_1'), signedUrl);

  for (const url of ['/relative.zip', 'https:storage.example/file', 'file:///local.zip', 'https://user:pass@storage.example/file']) {
    signedUrl = url;
    await assert.rejects(client.recipe_download('recipe_1', 'version_1'), { code: 'invalid_response' });
  }
  assert.equal(fetch.mock.callCount(), 5);
});

test('local execution bootstraps a verified cloud Recipe and later publishes into it', async (t) => {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-cloud-base-'));
  const localOptions = {
    data_dir, model_id: 'fixture', base_url: 'http://localhost:9/v1', api_key: 'fixture-model-key',
    config: {
      auto_start: false,
      headers: {
        Authorization: 'Bearer fixture-cosens-token', Cookie: 'session=fixture',
        'X-Auth-Type': 'api_key', 'X-Virtual-User-Id': 'vu_fixture', 'Idempotency-Key': 'fixture',
      },
    },
  };
  const offlineClient = new RSIClient(localOptions);
  const store = new Store(data_dir);
  setTestEnv(t, 'COSENS_RSI_BASE_URL', undefined);
  t.after(() => {
    offlineClient.close();
    store.close();
    rmSync(data_dir, { recursive: true, force: true });
  });
  const recipeId = 'recipe_official';
  const versionId = 'version_official';
  const context_path = join(data_dir, 'context.md');
  const callerPath = join(data_dir, 'caller-RECIPE.md');
  writeFileSync(context_path, 'Update the existing Recipe');
  writeFileSync(callerPath, '---\nname: Caller\ndescription: Caller input\n---\nDifferent local file.\n');
  const markdown = '---\nname: Published\ndescription: Published Recipe\n---\nOriginal cloud instructions.\n';
  const archive = zipSync({
    'RECIPE.md': strToU8(markdown),
    'resources/helper.bin': new Uint8Array([0, 1, 2, 255]),
    'manifest.json': strToU8(JSON.stringify({ entrypoint: 'RECIPE.md', files: ['RECIPE.md', 'resources/helper.bin'] })),
  });
  const digest = createHash('sha256').update(archive).digest('hex');
  const metadata = {
    id: recipeId, archived_at: null, active_version_id: versionId,
    selected_version: {
      id: versionId, object_id: recipeId, publication_state: 'published', package_sha256: digest,
    },
  };
  const get = `GET /api/rsi/recipes/${recipeId}`;
  const download = `POST /api/rsi/recipes/${recipeId}/versions/${versionId}/download-url`;
  const receipt = { recipe_id: recipeId, recipe_version_id: 'version_next' };
  const replies: Record<string, [number, unknown]> = {
    [get]: [200, { ...metadata, selected_version: { ...metadata.selected_version, package_sha256: '0'.repeat(64) } }],
    'GET /signed-recipe.zip': [200, archive],
    'POST /api/rsi/recipes_upsert': [200, receipt],
  };
  const request = {
    evidence: { context_path, files: [] },
    idempotency_key: 'rewrite-cloud-recipe',
    recipe_reference: { path: callerPath, recipe_id: recipeId, recipe_version_id: versionId },
  };

  await assert.rejects(offlineClient.execution_create(request), /config\.rsi_base_url.*region.*COSENS_RSI_BASE_URL/);
  await withService(replies, async (base_url, seen) => {
    const regionalRequests: string[] = [];
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, init) => {
      if (url instanceof URL && url.origin === 'https://friday-memeory-dev.rosettalab.top') {
        regionalRequests.push(url.pathname);
        return fetch(new URL(url.pathname + url.search, base_url), init);
      }
      return fetch(url, init);
    });
    const local = new RSIClient({ ...localOptions, region: 'CN-dev' });
    t.after(() => local.close());
    process.env.COSENS_RSI_BASE_URL = base_url + '/wrong';
    const signedUrl = new URL('/signed-recipe.zip', base_url).href;
    replies[download] = [200, { url: signedUrl }];
    replies['GET /signed-recipe.zip'] = [200, new Uint8Array(MAX_RECIPE_ZIP_BYTES + 1)];
    await assert.rejects(local.execution_create(request), /8 MiB/);
    replies['GET /signed-recipe.zip'] = [200, archive];
    await assert.rejects(local.execution_create(request), /SHA-256/);
    assert.deepEqual(await local.execution_list(), []);
    assert.deepEqual(await local.recipe_list(), []);
    replies[get] = [200, metadata];
    await assert.rejects(local.execution_create({
      ...request, recipe_reference: { ...request.recipe_reference, recipe_version_id: 'version_old' },
    }), /no longer active/);
    assert.deepEqual(await local.execution_list(), []);
    const cloud = new RSIClient({ mode: 'cloud', api_key: 'fixture' });
    await assert.rejects(cloud.execution_create(request), /requires local mode/);

    const [first, duplicate] = await Promise.all([local.execution_create(request), local.execution_create(request)]);
    assert.equal(duplicate.id, first.id);
    assert.deepEqual(await local.execution_list().then((rows) => rows.map(({ id }) => id)), [first.id]);
    const localVersion = await local.recipe_get(recipeId, versionId);
    assert.equal(localVersion.id, recipeId);
    assert.equal(localVersion.active_version_id, versionId);
    assert.equal(localVersion.selected_version?.id, versionId);
    const installed = join(data_dir, localVersion.storage_path, versionId);
    assert.equal(readFileSync(join(installed, 'RECIPE.md'), 'utf8'), markdown);
    assert.deepEqual(readFileSync(join(installed, 'resources/helper.bin')), Buffer.from([0, 1, 2, 255]));
    const enteredRecipe = first.evidence.find(({ role }) => role === 'recipe');
    assert.equal(enteredRecipe?.path, realpathSync(join(installed, 'RECIPE.md')));
    assert.equal(store.get<Execution>(first.id, 'execution').base_recipe_version_id, versionId);
    for (const request of seen.filter(({ url }) => url.startsWith('/api/'))) {
      assert.equal(request.headers.authorization, 'Bearer fixture-cosens-token');
      assert.equal(request.headers['x-virtual-user-id'], 'vu_fixture');
    }
    const storageRequests = seen.filter(({ url }) => url === '/signed-recipe.zip');
    assert.ok(storageRequests.length > 0);
    for (const { headers } of storageRequests) {
      for (const name of ['authorization', 'cookie', 'x-auth-type', 'x-virtual-user-id', 'idempotency-key'])
        assert.equal(headers[name], undefined, name);
    }
    assert.ok(seen.some(({ method, url }) => method === 'GET' && url.includes(`?version=${versionId}`)));

    const count = seen.length;
    const originalZip = join(data_dir, 'original.zip');
    writeFileSync(originalZip, archive);
    await assert.rejects(uploadLocalRecipe(store, originalZip, {
      base_url, local_recipe_id: recipeId, local_recipe_version_id: versionId,
    }), /already published in the cloud/);
    delete process.env.COSENS_RSI_BASE_URL;
    assert.equal((await offlineClient.execution_create(request)).id, first.id);
    const offline = await offlineClient.execution_create({
      ...request, idempotency_key: 'offline-cloud-recipe', recipe_reference: { path: callerPath, recipe_id: recipeId },
    });
    assert.notEqual(offline.id, first.id);
    assert.equal(store.get<Execution>(offline.id, 'execution').base_recipe_version_id, versionId);
    assert.equal(seen.length, count);
    await local.execution_cancel(offline.id);

    store.tx(() => {
      const version = store.append(store.get<Recipe>(recipeId, 'recipe'), {
        name: 'Published', description: 'Updated Recipe', instructions: 'Revised instructions.',
      }, undefined, { execution_id: first.id });
      store.publishRecipeVersion(recipeId, version.id);
      store.save<Execution>({
        ...store.get<Execution>(first.id, 'execution'), status: 'completed', recipe_version_id: version.id,
        result: { test_status: 'passed', published: true, provisional: false },
      });
    });
    const task = await local.task_get(first.id);
    assert.ok(task.artifact);
    const { recipe_id, recipe_version_id } = task;
    assert.equal(recipe_id, recipeId);
    assert.ok(recipe_version_id);
    assert.equal(recipe_version_id, task.artifact.recipe_version_id);
    assert.equal(task.recipe_zip_path, task.artifact.zip_path);
    const uploadOnly = new RSIClient({
      data_dir, region: 'CN-dev', config: { headers: localOptions.config.headers },
    });
    try {
      assert.deepEqual(await uploadOnly.recipes_upsert({ task_id: task.task_id }), receipt);
    } finally {
      uploadOnly.close();
    }
    assert.ok(regionalRequests.includes(`/api/rsi/recipes/${recipeId}`));
    assert.ok(regionalRequests.includes(`/api/rsi/recipes/${recipeId}/versions/${versionId}/download-url`));
    assert.equal(regionalRequests.at(-1), '/api/rsi/recipes_upsert');
    assert.equal(seen.at(-1)?.body.get('recipe_id'), recipeId);
    assert.equal((await local.task_get(first.id)).recipe_version_id, receipt.recipe_version_id);

    const draft = store.tx(() => store.append(store.get<Recipe>(recipeId, 'recipe'), {
      name: 'Local draft', description: 'Unpublished draft', instructions: 'Keep local changes.',
    }));
    const otherVersion = 'version_other_device';
    replies[get] = [200, {
      ...metadata, active_version_id: otherVersion,
      selected_version: { ...metadata.selected_version, id: otherVersion },
    }];
    replies[`POST /api/rsi/recipes/${recipeId}/versions/${otherVersion}/download-url`] = [200, { url: signedUrl }];
    const otherRequest = {
      ...request, idempotency_key: 'cloud-version-from-other-device',
      recipe_reference: { ...request.recipe_reference, recipe_version_id: otherVersion },
    };
    store.remember('recipe_cloud_upload_pending', recipeId, { cloud_recipe_id: recipeId }, {});
    await assert.rejects(local.execution_create(otherRequest), /pending local upload/);
    store.db.prepare("DELETE FROM idempotency WHERE scope='recipe_cloud_upload_pending' AND key=?").run(recipeId);
    const otherDevice = await local.execution_create(otherRequest);
    assert.equal(store.get<Execution>(otherDevice.id, 'execution').base_recipe_version_id, otherVersion);
    assert.equal((await local.recipe_get(recipeId)).active_version_id, receipt.recipe_version_id);
    assert.equal((await local.recipe_get(recipeId, draft.id)).selected_version?.content.name, 'Local draft');
    const native = await seedRecipe(data_dir, callerPath);
    const beforeMissing = seen.length;
    await assert.rejects(local.execution_create({
      ...request, idempotency_key: 'missing-native-version',
      recipe_reference: { path: callerPath, recipe_id: native.id, recipe_version_id: 'version_missing' },
    }), /local base Recipe version not found/);
    assert.equal(seen.length, beforeMissing);
  });
});


const originalEntry = '---\nname: Published\ndescription: Published Recipe\n---\nOriginal cloud instructions.\n';

function zipOf(files: Record<string, string>) {
  return zipSync(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, strToU8(text)])));
}

// The older bundle manifest, which describes each file instead of only listing it.
function describedBundle(files: Record<string, string>, helperSha256?: string, twice?: string) {
  const entries = Object.entries(files).map(([path, text]) => ({
    id: path === 'RECIPE.md' ? 'recipe' : 'helper', path, role: path === 'RECIPE.md' ? 'recipe' : 'script',
    mime_type: path === 'RECIPE.md' ? 'text/markdown' : 'text/x-python',
    size_bytes: Buffer.byteLength(text),
    sha256: 'sha256:' + (path !== 'RECIPE.md' && helperSha256 || createHash('sha256').update(text).digest('hex')),
  }));
  let manifest = JSON.stringify({
    artifact_format: 'recipe-bundle', bundle_schema_version: 1, entrypoint: 'RECIPE.md', entries,
  });
  if (twice) manifest = manifest.replace(`"${twice}":`, `"${twice}":0,"${twice}":`);
  return zipOf({ ...files, 'manifest.json': manifest });
}

// A ZIP behind other bytes whose directory offsets count from the start of the file.
function withLeadingData(archive: Uint8Array, prefix: string) {
  const data = Buffer.concat([Buffer.from(prefix), archive]);
  const end = data.length - 22;
  let cursor = data.readUInt32LE(end + 16) + prefix.length;
  data.writeUInt32LE(cursor, end + 16);
  for (let index = 0; index < data.readUInt16LE(end + 10); index++) {
    data.writeUInt32LE(data.readUInt32LE(cursor + 42) + prefix.length, cursor + 42);
    cursor += 46 + data.readUInt16LE(cursor + 28) + data.readUInt16LE(cursor + 30) + data.readUInt16LE(cursor + 32);
  }
  return data;
}

// Small ZIP64 archives as other tools write them. Both hold originalEntry and notes.txt.
const infoZip64 = Buffer.from( // Info-ZIP 3.0, `zip -X -fz`: sizes and the directory offset only in ZIP64 fields.
  'UEsDBC0AAAAIAGgnhV390I7s//////////8JABQAUkVDSVBFLm1kAQAQAFMAAAAAAAAASQAAAAAAAADT1dXlykvMTbVSCChNysks' +
  'zkhN4UpJLU4uyiwoyczPQxJWCEpNzixI5dIF6vAvykzPzEvMUUjOyS9NUcjMKy4pKk0GaSjW4wIAUEsDBC0AAAAAAGgnhV0Gaij7' +
  '//////////8JABQAbm90ZXMudHh0AQAQAAQAAAAAAAAABAAAAAAAAABrZXB0UEsBAh4DLQAAAAgAaCeFXf3QjuxJAAAA/////wkA' +
  'DAAAAAAAAQAAALSBAAAAAFJFQ0lQRS5tZAEACABTAAAAAAAAAFBLAQIeAy0AAAAAAGgnhV0Gaij7BAAAAP////8JAAwAAAAAAAEA' +
  'AAC0gYQAAABub3Rlcy50eHQBAAgABAAAAAAAAABQSwYGLAAAAAAAAAAeAy0AAAAAAAAAAAACAAAAAAAAAAIAAAAAAAAAhgAAAAAA' +
  'AADDAAAAAAAAAFBLBgcAAAAASQEAAAAAAAABAAAAUEsFBgAAAAACAAIAhgAAAP////8AAA==', 'base64');
const pythonZip64 = Buffer.from( // Python zipfile past its ZIP64 limit: sizes and entry offsets only in ZIP64 fields.
  'UEsDBC0AAAAAAGcnhV390I7s//////////8JABQAUkVDSVBFLm1kAQAQAFMAAAAAAAAAUwAAAAAAAAAtLS0KbmFtZTogUHVibGlz' +
  'aGVkCmRlc2NyaXB0aW9uOiBQdWJsaXNoZWQgUmVjaXBlCi0tLQpPcmlnaW5hbCBjbG91ZCBpbnN0cnVjdGlvbnMuClBLAwQtAAAA' +
  'AABnJ4VdBmoo+///////////CQAUAG5vdGVzLnR4dAEAEAAEAAAAAAAAAAQAAAAAAAAAa2VwdFBLAQItAy0AAAAAAGcnhV390I7s' +
  '//////////8JABQAAAAAAAAAAACAAQAAAABSRUNJUEUubWQBABAAUwAAAAAAAABTAAAAAAAAAFBLAQItAy0AAAAAAGcnhV0Gaij7' +
  '//////////8JABwAAAAAAAAAAACAAf////9ub3Rlcy50eHQBABgABAAAAAAAAAAEAAAAAAAAAI4AAAAAAAAAUEsGBiwAAAAAAAAA' +
  'LQAtAAAAAAAAAAAAAgAAAAAAAAACAAAAAAAAAJ4AAAAAAAAAzQAAAAAAAABQSwYHAAAAAGsBAAAAAAAAAQAAAFBLBQYAAAAAAgAC' +
  'AJ4AAADNAAAAAAA=', 'base64');
const zip64Files = { 'RECIPE.md': originalEntry, 'notes.txt': 'kept' };

// The ZIP64 end record may carry an extensible data sector, which makes it longer than usual.
function withExtensibleData(archive: Buffer, sector: Buffer) {
  const locator = archive.length - 22 - 20;
  const data = Buffer.concat([archive.subarray(0, locator), sector, archive.subarray(locator)]);
  data.writeBigUInt64LE(BigInt(44 + sector.length), locator - 56 + 4);
  return data;
}

function installedFiles(directory: string) {
  return Object.fromEntries((readdirSync(directory, { recursive: true }) as string[])
    .filter((path) => statSync(join(directory, path)).isFile())
    .map((path) => [path, readFileSync(join(directory, path), 'utf8')]));
}

async function bootstrapOriginal(
  t: TestContext, source: Uint8Array | ((directory: string) => Uint8Array),
  run: (client: RSIClient, create: (key?: string) => Promise<Execution>) => Promise<void>, content?: unknown,
) {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-cloud-original-'));
  const archive = typeof source === 'function' ? source(realpathSync(data_dir)) : source;
  const context_path = join(data_dir, 'context.md');
  writeFileSync(context_path, 'Update the existing Recipe');
  setTestEnv(t, 'COSENS_RSI_BASE_URL', undefined);
  const replies: Record<string, [number, unknown]> = {
    'GET /api/rsi/recipes/recipe_original': [200, {
      id: 'recipe_original', archived_at: null, active_version_id: 'version_original',
      selected_version: {
        id: 'version_original', object_id: 'recipe_original', publication_state: 'published',
        package_sha256: createHash('sha256').update(archive).digest('hex'),
        content,
      },
    }],
    'GET /signed-recipe.zip': [200, archive],
  };
  await withService(replies, async (base_url) => {
    replies['POST /api/rsi/recipes/recipe_original/versions/version_original/download-url'] =
      [200, { url: new URL('/signed-recipe.zip', base_url).href }];
    const client = new RSIClient({
      data_dir, model_id: 'fixture', base_url: 'http://localhost:9/v1', api_key: 'fixture-model-key',
      config: { auto_start: false, rsi_base_url: base_url, headers: { Authorization: 'Bearer fixture' } },
    });
    try {
      await run(client, (idempotency_key = 'original') => client.execution_create({
        evidence: { context_path, files: [] }, idempotency_key,
        recipe_reference: { path: context_path, recipe_id: 'recipe_original', recipe_version_id: 'version_original' },
      }));
    } finally {
      client.close();
      rmSync(data_dir, { recursive: true, force: true });
    }
  });
}

const originals: Record<string, [Uint8Array, Record<string, string>]> = {
  'a Markdown file': [strToU8(originalEntry), { 'RECIPE.md': originalEntry }],
  'a Markdown file with a byte order mark': [strToU8('﻿' + originalEntry), { 'RECIPE.md': '﻿' + originalEntry }],
  'a ZIP without a manifest': [
    zipOf({ 'RECIPE.md': originalEntry, 'notes.txt': 'kept' }), { 'RECIPE.md': originalEntry, 'notes.txt': 'kept' },
  ],
  'a ZIP inside one directory': [
    zipOf({ 'review/RECIPE.md': originalEntry, 'review/helpers/notes.txt': 'kept' }),
    { 'RECIPE.md': originalEntry, 'helpers/notes.txt': 'kept' },
  ],
  'a described bundle': [
    describedBundle({ 'RECIPE.md': originalEntry, 'scripts/check.py': 'print(1)\n' }),
    { 'RECIPE.md': originalEntry, 'scripts/check.py': 'print(1)\n' },
  ],
  'a ZIP behind leading data': [
    withLeadingData(zipOf({
      'RECIPE.md': originalEntry,
      'manifest.json': JSON.stringify({ entrypoint: 'RECIPE.md', files: ['RECIPE.md'] }),
    }), '#!/bin/sh\n'),
    { 'RECIPE.md': originalEntry },
  ],
  'a ZIP behind bytes its offsets ignore': [
    Buffer.concat([Buffer.from('#!/bin/sh\n'), zipOf({ 'RECIPE.md': originalEntry, 'notes.txt': 'kept' })]),
    { 'RECIPE.md': originalEntry, 'notes.txt': 'kept' },
  ],
  'a ZIP64 archive from Info-ZIP': [infoZip64, zip64Files],
  'a ZIP64 archive from Python': [pythonZip64, zip64Files],
  'a ZIP64 archive behind other bytes': [Buffer.concat([Buffer.from('#!/bin/sh\n'), pythonZip64]), zip64Files],
  'a ZIP64 archive with a longer end record': [withExtensibleData(pythonZip64, Buffer.from('EXTR')), zip64Files],
  'a ZIP64 archive with a longer end record behind other bytes': [
    Buffer.concat([Buffer.from('#!/bin/sh\n'), withExtensibleData(pythonZip64, Buffer.from('EXTR'))]), zip64Files],
};

test('local execution installs a stored package just under the ZIP limit', async (t) => {
  // These bytes do not compress, so packaging them again would exceed 8 MiB. What was published still installs.
  const files = {
    'RECIPE.md': strToU8(originalEntry),
    'data/a': randomBytes((4 << 20) - 300),
    'data/b': randomBytes((4 << 20) - 300 - Buffer.byteLength(originalEntry)),
  };
  const manifest = strToU8(JSON.stringify({ entrypoint: 'RECIPE.md', files: Object.keys(files) }));
  await bootstrapOriginal(t, zipSync({ ...files, 'manifest.json': manifest }, { level: 0 }), async (client, create) => {
    await create();
    const recipe = await client.recipe_get('recipe_original', 'version_original');
    const directory = join(client.data_dir, recipe.storage_path, 'version_original');
    assert.deepEqual(readFileSync(join(directory, 'data/b')), files['data/b']);
    // The Task ZIP made from these files stores what compression would only make larger.
    const packaged = buildRecipePackage(directory);
    assert.ok(packaged.byteLength <= 8 << 20);
    const read = readRecipePackage(packaged);
    assert.deepEqual([...read.keys()].sort(), Object.keys(files).sort());
    for (const [path, bytes] of read) assert.deepEqual(Buffer.from(bytes), Buffer.from(files[path as keyof typeof files]));
  });
});

test('ZIP64 records are held to the same limits and must agree', () => {
  assert.deepEqual([...readPublishedRecipe(infoZip64).keys()].sort(), Object.keys(zip64Files).sort());
  const changed = (change: (data: Buffer, record: number) => void) => {
    const data = Buffer.from(pythonZip64);
    change(data, data.length - 22 - 20 - 56);
    return data;
  };
  const cases: [Buffer, RegExp][] = [
    // More entries than allowed, said by the ZIP64 record alone.
    [changed((data, record) => {
      data.writeBigUInt64LE(257n, record + 24);
      data.writeBigUInt64LE(257n, record + 32);
      data.writeUInt32LE(0xffffffff, data.length - 22 + 8);
    }), /exceeds 256 entries/],
    // The ZIP64 record states another length than it has.
    [changed((data, record) => data.writeBigUInt64LE(48n, record + 4)), /invalid central directory/],
    // The two end records disagree.
    [changed((data) => data.writeUInt16LE(1, data.length - 22 + 10)), /invalid central directory/],
    // A directory size no archive can hold.
    [changed((data, record) => data.writeBigUInt64LE(1n << 62n, record + 40)), /invalid ZIP64 value/],
    // An unpacked size over the file limit, said by the entry's ZIP64 field alone.
    [changed((data) => {
      const entry = data.indexOf('PK\x01\x02');
      data.writeBigUInt64LE(BigInt(5 << 20), entry + 46 + data.readUInt16LE(entry + 28) + 4);
    }), /file exceeds 4 MiB/],
    // An entry that leaves a value to a ZIP64 field it does not have.
    [changed((data) => {
      const entry = data.indexOf('PK\x01\x02');
      data.writeUInt16LE(2, entry + 46 + data.readUInt16LE(entry + 28));
    }), /invalid entry/],
  ];
  for (const [archive, message] of cases) assert.throws(() => readPublishedRecipe(archive), message);
});

test('a package that fits compressed is built as before', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rsi-package-'));
  writeFileSync(join(directory, 'RECIPE.md'), originalEntry);
  writeFileSync(join(directory, 'empty'), '');
  const data = Buffer.from(buildRecipePackage(directory));
  rmSync(directory, { recursive: true, force: true });
  // The compression method of every central directory record.
  const methods = new Set<number>();
  for (let at = data.indexOf('PK\x01\x02'); at >= 0; at = data.indexOf('PK\x01\x02', at + 4))
    methods.add(data.readUInt16LE(at + 10));
  assert.deepEqual([...methods], [8]);
});

function longResource(bytes: number) {
  const parts = [];
  while (bytes > 255) {
    const length = Math.min(255, bytes - 2);
    parts.push('c'.repeat(length));
    bytes -= length + 1;
  }
  return [...parts, 'd'.repeat(bytes)].join('/');
}

function installBudget(root: string) {
  const prefix = join(root, 'recipes', 'recipe_original', 'version_original') + '/';
  return process.platform === 'darwin' ? 1023 - Buffer.byteLength(prefix) : 1024;
}

test('local execution installs the longest paths allowed', async (t) => {
  const files: Record<string, string> = {
    'RECIPE.md': originalEntry,
    ['a'.repeat(255)]: '1', ['é'.repeat(127)]: '2', [Array(32).fill('b').join('/')]: '3',
  };
  await bootstrapOriginal(t, root => {
    files[longResource(installBudget(root))] = '4';
    return zipOf(files);
  }, async (client, create) => {
    await create();
    const recipe = await client.recipe_get('recipe_original', 'version_original');
    assert.deepEqual(installedFiles(join(client.data_dir, recipe.storage_path, 'version_original')), files);
  });
});

test('archive limit stays portable and overflowing the device path leaves no version', async t => {
  const max = longResource(1024);
  assert.ok(readPublishedRecipe(zipOf({ 'RECIPE.md': originalEntry, [max]: '4' })).has(max));
  await bootstrapOriginal(t, root =>
    zipOf({ 'RECIPE.md': originalEntry, [longResource(installBudget(root) + 1)]: '4' }),
    async (client, create) => {
      await assert.rejects(create(), (err: RSIError) =>
        err.code === 'invalid_argument' && /path is too long/.test(err.message));
      assert.deepEqual(await client.execution_list(), []);
      assert.deepEqual(await client.recipe_list(), []);
      assert.equal(readdirSync(client.data_dir!, { recursive: true }).some(name =>
        String(name).includes('version_original') || String(name).includes('.r-')), false);
    });
});

for (const [kind, [archive, expected]] of Object.entries(originals)) {
  test(`local execution installs ${kind} byte for byte`, async (t) => {
    await bootstrapOriginal(t, archive, async (client, create) => {
      await create();
      const recipe = await client.recipe_get('recipe_original', 'version_original');
      const directory = join(client.data_dir, recipe.storage_path, 'version_original');
      assert.deepEqual(installedFiles(directory), expected);
      // The next version made from this base is a package of its own and uploads as one.
      assert.deepEqual([...readRecipePackage(buildRecipePackage(directory))]
        .map(([path, bytes]) => [path, Buffer.from(bytes).toString('utf8')]).sort(), Object.entries(expected).sort());
    });
  });
}

const body = '# Month end\n\nCheck the ledger.\n';
const catalog = { name: 'Month "end": über', description: 'Close the month\nbefore reporting', instructions: 'x' };
const catalogHeader = '---\nname: "Month \\"end\\": über"\ndescription: "Close the month\\nbefore reporting"\n---\n\n';
const partial = '---\nname: Only a name\n---\n\nCheck the ledger.\n';
const headerless: Record<string, [Uint8Array, Record<string, string>]> = {
  'a Markdown file': [strToU8(body), { 'RECIPE.md': catalogHeader + body }],
  'a Markdown file with a byte order mark': [strToU8('\uFEFF' + body), { 'RECIPE.md': catalogHeader + body }],
  'a header without a description': [strToU8(partial), { 'RECIPE.md': catalogHeader + partial }],
  'a ZIP without a manifest': [
    zipOf({ 'RECIPE.md': body, 'notes.txt': 'kept' }), { 'RECIPE.md': catalogHeader + body, 'notes.txt': 'kept' },
  ],
  'a ZIP inside one directory': [zipOf({ 'review/RECIPE.md': body }), { 'RECIPE.md': catalogHeader + body }],
};

for (const [kind, [archive, expected]] of Object.entries(headerless)) {
  test(`local execution adds the catalog header to the installed copy of ${kind}`, async (t) => {
    await bootstrapOriginal(t, archive, async (client, create) => {
      const created = await create();
      const recipe = await client.recipe_get('recipe_original', 'version_original');
      const directory = join(client.data_dir, recipe.storage_path, 'version_original');
      assert.deepEqual(installedFiles(directory), expected);
      assert.equal(recipe.selected_version?.content.name, catalog.name);
      assert.equal(recipe.selected_version?.content.description, catalog.description);
      // The digest recorded for the base is the one of the original, and the installed copy is found again.
      assert.equal(recipe.selected_version?.provenance.package_sha256, createHash('sha256').update(archive).digest('hex'));
      assert.notEqual((await create('again')).id, created.id);
      assert.deepEqual([...readRecipePackage(buildRecipePackage(directory))]
        .map(([path, bytes]) => [path, Buffer.from(bytes).toString('utf8')]).sort(), Object.entries(expected).sort());
    }, catalog);
  });
}

test('a header the catalog cannot fill takes the cloud defaults', async (t) => {
  await bootstrapOriginal(t, strToU8(body), async (client, create) => {
    await create();
    const recipe = await client.recipe_get('recipe_original', 'version_original');
    assert.deepEqual(installedFiles(join(client.data_dir, recipe.storage_path, 'version_original')),
      { 'RECIPE.md': '---\nname: "Recipe"\ndescription: "Imported Recipe"\n---\n\n' + body });
  });
});

const refused: Record<string, [Uint8Array, RegExp]> = {
  // A package that carries a manifest.json is held to its own RECIPE.md, as in the cloud.
  'a listed package without frontmatter': [
    zipOf({ 'RECIPE.md': body, 'manifest.json': JSON.stringify({ entrypoint: 'RECIPE.md', files: ['RECIPE.md'] }) }),
    /frontmatter/,
  ],
  'a described bundle without frontmatter': [describedBundle({ 'RECIPE.md': body }), /frontmatter/],
  'bytes that are not text': [Uint8Array.from([0xff, 0xfe, 0x20]), /UTF-8/],
  'a header that would not fit the entrypoint': [new Uint8Array(4 << 20).fill(0x78), /exceeds/],
  'a ZIP with two top directories': [zipOf({ 'review/RECIPE.md': originalEntry, 'other/notes.txt': '' }), /RECIPE\.md/],
  'a described bundle with a wrong digest': [
    describedBundle({ 'RECIPE.md': originalEntry, 'scripts/check.py': 'print(1)\n' }, '0'.repeat(64)), /manifest\.json/,
  ],
  // The installed folder must stay readable: its next package adds its own manifest.json and counts it.
  'a second spelling of manifest.json': [
    zipOf({ 'RECIPE.md': originalEntry, 'Manifest.json': '{}' }), /conflicting paths/,
  ],
  'a nested manifest.json': [
    zipOf({ 'review/RECIPE.md': originalEntry, 'review/manifest.json': '{}' }), /conflicting paths/,
  ],
  'too many files to package again': [
    zipOf({
      'RECIPE.md': originalEntry,
      ...Object.fromEntries(Array.from({ length: 255 }, (_, index) => [`notes/${index}.txt`, ''])),
    }), /256 entries/,
  ],
  'two spellings of one directory': [
    zipOf({ 'RECIPE.md': originalEntry, 'Docs/one.txt': '', 'docs/two.txt': '' }), /conflicting paths/,
  ],
  'a name the device cannot hold': [zipOf({ 'RECIPE.md': originalEntry, ['a'.repeat(256)]: '' }), /path is too long/],
  'a name with too many bytes': [zipOf({ 'RECIPE.md': originalEntry, ['é'.repeat(128)]: '' }), /path is too long/],
  'too many directory levels': [
    zipOf({ 'RECIPE.md': originalEntry, [Array(33).fill('a').join('/')]: '' }), /path is too long/,
  ],
  'a path with too many bytes': [
    zipOf({ 'RECIPE.md': originalEntry, [Array(5).fill('a'.repeat(255)).join('/')]: '' }), /path is too long/,
  ],
  // Exactly 32 MiB unpacked: no room is left for the manifest.json of the next package.
  'contents with no room for the next manifest': [
    zipSync({
      'RECIPE.md': strToU8(originalEntry),
      ...Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`data/${index}`, new Uint8Array(4 << 20)])),
      'data/rest': new Uint8Array((4 << 20) - Buffer.byteLength(originalEntry)),
    }), /unpacked contents exceed/,
  ],
  'a described bundle naming one field twice': [
    describedBundle({ 'RECIPE.md': originalEntry, 'scripts/check.py': 'print(1)\n' }, undefined, 'size_bytes'),
    /manifest\.json/,
  ],
};

for (const [kind, [archive, message]] of Object.entries(refused)) {
  test(`local execution refuses ${kind}`, async (t) => {
    await bootstrapOriginal(t, archive, async (client, create) => {
      await assert.rejects(create(), message);
      assert.deepEqual(await client.execution_list(), []);
      assert.deepEqual(await client.recipe_list(), []);
    });
  });
}

test('local upsert selects the exact Task ZIP and replays even when its ZIP is pruned', async (t) => {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-local-zip-'));
  t.after(() => rmSync(data_dir, { recursive: true, force: true }));
  const path = join(data_dir, 'RECIPE.md');
  const zip = join(data_dir, 'recipe.zip');
  const firstMarkdown = '---\nname: Report\ndescription: Generate the report\n---\nDraft one\n';
  writeFileSync(path, firstMarkdown);
  const headers = {
    Authorization: 'Bearer fixture-access-token',
    'X-Auth-Type': 'access_token',
    'X-Virtual-User-Id': 'vu_fixture',
    'Content-Type': 'application/json',
    'Content-Length': '0',
    'Idempotency-Key': 'model-key',
  };
  const localOptions = {
    data_dir,
    model_id: 'fixture', base_url: 'http://localhost:9/v1', api_key: 'fixture-model-key',
    config: { auto_start: false, headers },
  };
  const local = new RSIClient(localOptions);
  const otherTenant = new RSIClient({
    ...localOptions, config: { ...localOptions.config, headers: { ...headers, 'X-Virtual-User-Id': 'vu_other' } },
  });
  const uploadStore = new Store(data_dir);
  const uploadVersion = (path: string, options: Parameters<typeof uploadLocalRecipe>[2]) =>
    uploadLocalRecipe(uploadStore, path, options, new Headers(headers));
  t.after(() => { local.close(); otherTenant.close(); uploadStore.close(); });
  const recipe = await seedRecipe(data_dir, path);
  const firstLocalVersion = recipe.active_version_id!;
  const firstDirectory = join(data_dir, recipe.storage_path, firstLocalVersion);
  writeFileSync(join(firstDirectory, 'helper.py'), 'print(42)\n');
  writeFileSync(zip, buildRecipePackage(firstDirectory));
  const contextPath = join(data_dir, 'context.md');
  writeFileSync(contextPath, 'Example task context');
  const execution = await local.execution_create({
    evidence: { context_path: contextPath, files: [] },
    idempotency_key: 'recipe-upload-execution',
    recipe_reference: { path, recipe_id: recipe.id },
  });
  const first = { recipe_id: 'recipe_cloud', recipe_version_id: 'version_cloud_1' };
  const second = { recipe_id: 'recipe_cloud', recipe_version_id: 'version_cloud_2' };
  const replies: Record<string, [number, unknown]> = { 'POST /api/rsi/recipes_upsert': [200, first] };
  await withService(replies, async (base_url, seen) => {
    setTestEnv(t, 'COSENS_API_KEY', 'fixture-ambient-key');
    const initial = { base_url, local_recipe_id: recipe.id, local_recipe_version_id: firstLocalVersion };
    const selectedUpload = { task_id: execution.id };
    const priorPair = { recipe_id: recipe.id, recipe_version_id: firstLocalVersion };
    await assert.rejects(local.recipes_upsert(zip), /requires \{ task_id \}/);
    await assert.rejects(local.recipes_upsert(zip, initial as never), /requires \{ task_id \}/);
    await assert.rejects(local.recipes_upsert(priorPair as never), /Unrecognized key/);
    await assert.rejects(local.recipes_upsert({ ...selectedUpload, ...priorPair } as never), /Unrecognized key/);
    await assert.rejects(local.recipes_upsert({ ...selectedUpload, local_recipe_id: recipe.id } as never), /Unrecognized key/);
    for (const removedOptions of [
      { base_url }, { api_key: 'old-key' }, { virtualUserId: 'vu_override' },
    ]) {
      await assert.rejects(local.recipes_upsert({ ...selectedUpload, ...removedOptions } as never), /Unrecognized key/);
    }
    await assert.rejects(local.recipes_upsert(selectedUpload), /has no approved Recipe version/);
    await assert.rejects(uploadVersion(zip, initial), /finish the pending Recipe execution/);
    assert.equal(seen.length, 0);
    const setup = new Database(join(data_dir, 'rsi-ts.sqlite3'));
    try {
      setup.prepare(`UPDATE executions SET status='completed', recipe_version_id=?,
        details=json_set(details, '$.test_results', json(?), '$.result', json(?)) WHERE id=?`)
        .run(firstLocalVersion, JSON.stringify([{
          id: 'test-persisted', recipe_id: recipe.id, version_id: firstLocalVersion,
        }]), JSON.stringify({ test_status: 'passed', published: true, provisional: false }), execution.id);
      setup.prepare('INSERT INTO idempotency VALUES (?,?,?,?)').run(
        'recipe_retry', 'old-retry-key', JSON.stringify({ recipe_id: recipe.id }),
        JSON.stringify({ id: execution.id, fence: 0 }),
      );
    } finally {
      setup.close();
    }
    const secondLocalVersion = uploadStore.tx(() => {
      const version = uploadStore.append(uploadStore.get<Recipe>(recipe.id, 'recipe'), {
        name: 'Report', description: 'Generate the report', instructions: 'Draft two',
      });
      uploadStore.publishRecipeVersion(recipe.id, version.id);
      return version.id;
    });
    assert.equal((await local.recipe_get(recipe.id)).active_version_id, secondLocalVersion);
    const packages = join(data_dir, 'task-packages');
    mkdirSync(packages);
    writeFileSync(join(packages, `${execution.id}.zip`), 'orphan from interrupted commit');
    const task = await local.task_get(execution.id);
    assert.equal(task.recipe_id, recipe.id);
    assert.equal(task.recipe_version_id, firstLocalVersion);
    assert.ok(task.artifact);
    assert.equal(task.artifact.recipe_id, recipe.id);
    assert.equal(task.artifact.recipe_version_id, firstLocalVersion);
    assert.equal(task.recipe_zip_path, task.artifact.zip_path);
    assert.ok(isAbsolute(task.artifact.zip_path));
    assert.deepEqual(readFileSync(task.artifact.zip_path), readFileSync(zip));
    const original = readFileSync(zip);
    const repacked = Buffer.concat([original, Buffer.from('x')]);
    repacked.writeUInt16LE(1, original.length - 2);
    const repackedZip = join(data_dir, 'repacked.zip');
    writeFileSync(repackedZip, repacked);
    await assert.rejects(uploadVersion(repackedZip, initial), /frozen Task Recipe ZIP/);
    assert.equal(seen.length, 0);
    replies['POST /api/rsi/recipes_upsert'] = [503, { error: { code: 'unavailable', message: 'retry Task upload' } }];
    delete process.env.COSENS_RSI_BASE_URL;
    await assert.rejects(local.recipes_upsert(selectedUpload), /config\.rsi_base_url.*COSENS_RSI_BASE_URL/);
    assert.equal(seen.length, 0);
    process.env.COSENS_RSI_BASE_URL = base_url;
    const initialUpload = local.recipes_upsert(selectedUpload);
    delete process.env.COSENS_RSI_BASE_URL;
    await assert.rejects(initialUpload, /retry Task upload/);
    await assert.rejects(local.recipes_upsert(selectedUpload), /config\.rsi_base_url.*COSENS_RSI_BASE_URL/);
    process.env.COSENS_RSI_BASE_URL = base_url;
    await assert.rejects(otherTenant.recipes_upsert(selectedUpload), /another upload is pending/);
    assert.equal(seen.length, 1);
    const pendingKey = seen[0].headers['idempotency-key'];
    const setPendingBase = (value: string) => uploadStore.db
      .prepare("UPDATE idempotency SET request=json_set(request, '$.base_url', ?) WHERE scope=?")
      .run(value, 'recipe_cloud_upload_pending');
    seen.length = 0;
    rmSync(task.artifact.zip_path);
    replies['POST /api/rsi/recipes_upsert'] = [200, first];
    process.env.COSENS_RSI_BASE_URL = base_url + '/wrong';
    const uploadOnly = new RSIClient({
      data_dir, region: 'US', config: { headers, rsi_base_url: `${base_url}/` },
    });
    try {
      // A pending upload resumes only on the exact recorded RSI mount.
      for (const recorded of [`${base_url}/v1`, `${base_url}/api/v1`, `${base_url}/api`, base_url]) {
        setPendingBase(recorded);
        await assert.rejects(uploadOnly.recipes_upsert(selectedUpload), /another upload is pending/);
      }
      assert.equal(seen.length, 0);
      setPendingBase(`${base_url}/api/rsi`);
      assert.deepEqual(await uploadOnly.recipes_upsert(selectedUpload), first);
    } finally {
      uploadOnly.close();
    }
    process.env.COSENS_RSI_BASE_URL = base_url;
    assert.equal(seen[0].headers['idempotency-key'], pendingKey);
    assert.deepEqual(await local.recipes_upsert(selectedUpload), first);
    assert.deepEqual(await local.recipes_upsert({ ...selectedUpload, recipe_id: first.recipe_id }), first);
    await assert.rejects(otherTenant.recipes_upsert(selectedUpload), /different arguments/);
    assert.equal(seen[0].body.get('recipe_id'), null);
    assert.deepEqual(Buffer.from(await seen[0].body.get('file').arrayBuffer()), readFileSync(zip));
    assert.equal(seen[0].headers.authorization, 'Bearer fixture-access-token');
    assert.equal(seen[0].headers['x-auth-type'], 'access_token');
    assert.equal(seen[0].headers['x-virtual-user-id'], 'vu_fixture');
    assert.match(String(seen[0].headers['content-type']), /^multipart\/form-data; boundary=/);
    assert.match(String(seen[0].headers['idempotency-key']), /^local-recipe-upload-[0-9a-f]{64}$/);
    const synced = await local.recipe_get(recipe.id, firstLocalVersion);
    assert.equal(synced.id, first.recipe_id);
    assert.equal(synced.selected_version?.id, first.recipe_version_id);
    assert.equal(synced.storage_path, recipe.storage_path);
    assert.equal(readFileSync(join(data_dir, synced.storage_path, first.recipe_version_id, 'helper.py'), 'utf8'), 'print(42)\n');
    const resumed = await local.execution_get(execution.id);
    assert.equal(resumed.id, execution.id);
    assert.equal(resumed.recipe_id, first.recipe_id);
    assert.equal(resumed.recipe_version_id, first.recipe_version_id);
    const syncedTask = await local.task_get(execution.id);
    assert.deepEqual(syncedTask.artifact, { zip_path: task.artifact.zip_path, ...first });
    assert.equal(syncedTask.recipe_id, first.recipe_id);
    assert.equal(syncedTask.recipe_version_id, first.recipe_version_id);
    assert.equal(syncedTask.recipe_zip_path, task.artifact.zip_path);
    assert.deepEqual(resumed.test_results, [{
      id: 'test-persisted', recipe_id: first.recipe_id, version_id: first.recipe_version_id,
    }]);
    const listed = await local.recipe_list({ recipe_ids: [recipe.id, first.recipe_id] });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].recipe_id, first.recipe_id);
    assert.deepEqual(await local.recover({ recipe_id: first.recipe_id, retry_key: 'old-retry-key' }), {
      started: 0, recipe_id: first.recipe_id, execution_id: execution.id,
    });

    const nextZip = join(data_dir, 'recipe-v2.zip');
    const setSyncedBase = (value: string) => uploadStore.db
      .prepare("UPDATE idempotency SET request=json_set(request, '$.base_url', ?) WHERE scope IN (?,?)")
      .run(value, 'recipe_cloud_upload_receipt', 'recipe_cloud_identity');
    writeFileSync(nextZip, buildRecipePackage(join(data_dir, recipe.storage_path, secondLocalVersion)));
    replies['POST /api/rsi/recipes_upsert'] = [200, second];
    const nextUpload = { ...initial, local_recipe_version_id: secondLocalVersion };
    // A Recipe synchronized under another mount stays bound to that mount.
    setSyncedBase(base_url);
    await assert.rejects(uploadVersion(nextZip, nextUpload), /different cloud endpoint/);
    setSyncedBase(`${base_url}/api/rsi`);
    assert.deepEqual(await uploadVersion(nextZip, nextUpload), second);
    assert.equal(seen[1].body.get('recipe_id'), first.recipe_id);
    assert.deepEqual(await uploadVersion(zip, initial), first);
    assert.deepEqual(await uploadVersion(zip, {
      ...initial, local_recipe_id: first.recipe_id, local_recipe_version_id: first.recipe_version_id,
    }), first);
    assert.equal(seen.length, 2);

    const reopened = new RSIClient({ data_dir, config: null });
    try {
      const current = await reopened.recipe_get(recipe.id);
      assert.equal(current.id, second.recipe_id);
      assert.equal(current.selected_version?.id, second.recipe_version_id);
      const previous = await reopened.recipe_get(recipe.id, firstLocalVersion);
      assert.equal(previous.selected_version?.id, first.recipe_version_id);
      assert.equal(readFileSync(join(data_dir, current.storage_path, first.recipe_version_id, 'RECIPE.md'), 'utf8'), firstMarkdown);
      assert.equal(readFileSync(join(data_dir, current.storage_path, firstLocalVersion, 'RECIPE.md'), 'utf8'), firstMarkdown);
    } finally {
      reopened.close();
    }
    const db = new Database(join(data_dir, 'rsi-ts.sqlite3'), { readonly: true });
    try {
      assert.deepEqual(db.prepare('SELECT id,recipe_id,recipe_version_id FROM recipes').all(), [{
        id: execution.id, recipe_id: first.recipe_id, recipe_version_id: first.recipe_version_id,
      }]);
      assert.deepEqual(db.prepare('SELECT id FROM versions WHERE recipe_id=? ORDER BY number').all(first.recipe_id), [
        { id: first.recipe_version_id }, { id: second.recipe_version_id },
      ]);
      assert.deepEqual(db.prepare('SELECT id,recipe_id,recipe_version_id FROM executions').get(), {
        id: execution.id, recipe_id: first.recipe_id, recipe_version_id: first.recipe_version_id,
      });
      assert.deepEqual(db.pragma('foreign_key_check'), []);
      assert.equal(db.prepare('SELECT 1 FROM idempotency WHERE scope=?').get('recipe_cloud_upload_pending'), undefined);
      assert.doesNotMatch(JSON.stringify(db.prepare('SELECT request,result FROM idempotency').all()), /fixture-access-token/);
    } finally {
      db.close();
    }
    rmSync(task.artifact.zip_path);
    rmSync(join(data_dir, synced.storage_path, first.recipe_version_id), { recursive: true });
    const prunedTask = await local.task_get(execution.id);
    assert.equal(prunedTask.recipe_id, first.recipe_id);
    assert.equal(prunedTask.recipe_version_id, first.recipe_version_id);
    assert.equal(prunedTask.recipe_zip_path, null);
    assert.equal(prunedTask.artifact, null);
    assert.deepEqual(await local.recipes_upsert(selectedUpload), first);
    await assert.rejects(local.recipes_upsert({ ...first, base_url } as never), /Unrecognized key/);
    await assert.rejects(local.recipes_upsert({ ...selectedUpload, idempotency_key: 'changed-key' }), /different arguments/);
    process.env.COSENS_RSI_BASE_URL = base_url + '/other';
    await assert.rejects(local.recipes_upsert(selectedUpload), /different arguments/);
    process.env.COSENS_RSI_BASE_URL = base_url;
    assert.equal(seen.length, 2);
    const alias = await seedRecipe(data_dir, path);
    await assert.rejects(uploadVersion(zip, { ...initial, local_recipe_id: alias.id }), /version does not belong/);
    assert.equal(seen.length, 2);
    const aliasZip = join(data_dir, 'alias.zip');
    writeFileSync(aliasZip, buildRecipePackage(join(data_dir, alias.storage_path, alias.active_version_id!)));
    await assert.rejects(uploadVersion(aliasZip, {
      ...initial, local_recipe_id: alias.id, local_recipe_version_id: alias.active_version_id!,
    }), /already used locally/);
    assert.equal((await local.recipe_get(alias.id)).id, alias.id);
  });
});

test('local publication can bind an explicit cloud target and safely resume that reservation', async (t) => {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-explicit-target-'));
  const client = new RSIClient({
    data_dir, model_id: 'fixture', base_url: 'http://localhost:9/v1', api_key: 'fixture-model-key',
    config: { auto_start: false, headers: { Authorization: 'Bearer fixture-access-token' } },
  });
  const store = new Store(data_dir);
  t.after(() => { client.close(); store.close(); rmSync(data_dir, { recursive: true, force: true }); });
  const context_path = join(data_dir, 'context.md');
  writeFileSync(context_path, 'Task context.');
  const resourceBytes = Buffer.from([0, 255, 42]);
  const approve = async (
    idempotency_key: string, recipe_reference?: { path: string; recipe_id: string }, reuseVersion?: string,
  ) => {
    const execution = await client.execution_create({ evidence: { context_path, files: [] }, idempotency_key, recipe_reference });
    store.tx(() => {
      const recipe = store.get<Recipe>(execution.recipe_id!, 'recipe');
      const version = reuseVersion ? store.version(recipe.id, reuseVersion)
        : store.append(recipe, { name: 'Approved', description: 'Fixture', instructions: 'Write output.' });
      if (!reuseVersion) {
        const resources = join(data_dir, recipe.storage_path, version.id, 'resources');
        mkdirSync(resources);
        writeFileSync(join(resources, 'data.bin'), resourceBytes);
      }
      store.publishRecipeVersion(recipe.id, version.id);
      store.save<Execution>({
        ...store.get<Execution>(execution.id, 'execution'), status: 'completed', recipe_version_id: version.id,
        result: { test_status: 'passed', published: true, provisional: false },
      });
    });
    const task = await client.task_get(execution.id);
    assert.ok(task.recipe_id && task.recipe_version_id && task.recipe_zip_path);
    return task;
  };

  const first = await approve('first');
  const other = await approve('other');
  const target = 'recipe_shared_cloud';
  const receipt = { recipe_id: target, recipe_version_id: 'version_bound_cloud' };
  const endpoint = 'POST /api/rsi/recipes_upsert';
  const replies: Record<string, [number, unknown]> = {
    [endpoint]: [503, { error: { code: 'unavailable', message: 'retry the target' } }],
  };
  await withService(replies, async (baseUrl, seen) => {
    const upload = { task_id: first.task_id };
    await assert.rejects(client.recipes_upsert({ ...upload, recipe_id: target }), /retry the target/);
    assert.equal(seen[0].body.get('recipe_id'), target);
    const sha = createHash('sha256').update(readFileSync(first.recipe_zip_path!)).digest('hex');
    const key = createHash('sha256').update([first.recipe_id, first.recipe_version_id, sha, target].join('\0')).digest('hex');
    assert.equal(seen[0].headers['idempotency-key'], `local-recipe-upload-${key}`);
    await assert.rejects(client.recipes_upsert({ task_id: other.task_id, recipe_id: target }), /pending local upload/);
    await assert.rejects(client.recipes_upsert({ ...upload, recipe_id: 'recipe_different' }), /another upload is pending/);
    assert.equal(seen.length, 1);

    replies[endpoint] = [200, { ...receipt, recipe_id: 'recipe_wrong_receipt' }];
    await assert.rejects(client.recipes_upsert(upload), /mismatched or invalid IDs/);
    assert.equal(seen[1].body.get('recipe_id'), target);
    assert.equal(seen[1].headers['idempotency-key'], seen[0].headers['idempotency-key']);
    replies[endpoint] = [200, receipt];
    assert.deepEqual(await client.recipes_upsert(upload), receipt);
    assert.equal(seen[2].body.get('recipe_id'), target);
    assert.equal(seen[2].headers['idempotency-key'], seen[0].headers['idempotency-key']);
    const synced = await client.task_get(first.task_id);
    assert.equal(synced.task_id, first.task_id);
    assert.equal(synced.recipe_id, target);
    assert.equal(synced.recipe_version_id, receipt.recipe_version_id);
    assert.equal(synced.recipe_zip_path, first.recipe_zip_path);
    assert.deepEqual(await client.recipes_upsert({ ...upload, recipe_id: target }), receipt);
    await assert.rejects(client.recipes_upsert({ ...upload, recipe_id: 'recipe_different' }), /different arguments/);
    await assert.rejects(client.recipes_upsert({ task_id: other.task_id, recipe_id: first.recipe_id! }), /already used locally/);
    assert.equal(seen.length, 3);

    const recipe = await client.recipe_get(target);
    const path = join(data_dir, recipe.storage_path, receipt.recipe_version_id, 'RECIPE.md');
    const next = await approve('next', { path, recipe_id: target });
    await assert.rejects(client.recipes_upsert({
      task_id: next.task_id, recipe_id: 'recipe_different',
    }), /already linked to a different cloud Recipe/);
    assert.equal(seen.length, 3);
    const nextReceipt = { recipe_id: target, recipe_version_id: 'version_next_cloud' };
    replies[endpoint] = [200, nextReceipt];
    assert.deepEqual(await client.recipes_upsert({ task_id: next.task_id }), nextReceipt);
    assert.equal(seen[3].body.get('recipe_id'), target);

    const original = await client.recipe_get(other.recipe_id!);
    const sibling = await approve('sibling', {
      recipe_id: original.id, path: join(data_dir, original.storage_path, other.recipe_version_id!, 'RECIPE.md'),
    }, other.recipe_version_id!);
    const draft = store.tx(() => store.append(store.get<Recipe>(target, 'recipe'), {
      name: 'Draft', description: 'Fixture', instructions: 'Keep this draft.',
    }));
    const materialId = `material_${'0'.repeat(32)}`;
    const criterion = { id: 'output', description: 'Write the output', source: 'task', required: true };
    const rubric = store.append(
      store.insert('rubrics', { name: 'Task Rubrics', description: '', latest_version_id: null }),
      { criteria: [{ ...criterion, evidence: [{ material_id: materialId, locator: `${materialId}/private.txt` }] }] },
    );
    store.save<Execution>({ ...store.get<Execution>(other.execution_id, 'execution'), rubrics_version_id: rubric.id });
    const link = { task_id: other.task_id, recipe_id: target };
    const linked = { recipe_id: target, recipe_version_id: 'version_cross_task' };
    const differentTenant = new RSIClient({
      data_dir,
      config: { headers: { Authorization: 'Bearer fixture-access-token', 'X-Virtual-User-Id': 'different' } },
    });
    try {
      await assert.rejects(differentTenant.recipes_upsert(link), /target Recipe was synchronized to a different/);
    } finally {
      differentTenant.close();
    }
    assert.equal(seen.length, 4);
    replies[endpoint] = [503, { error: { code: 'unavailable', message: 'retry the association' } }];
    await assert.rejects(client.recipes_upsert(link), /retry the association/);
    await assert.rejects(client.recipes_upsert({ ...link, expected_latest_version_id: 'other_version' } as never), /Unrecognized key/);
    await assert.rejects(client.recipes_upsert({ task_id: sibling.task_id, recipe_id: target }), /another upload is pending/);
    const frozen = readFileSync(other.recipe_zip_path!);
    const digest = createHash('sha256').update(frozen).digest('hex');
    const scopedKey = createHash('sha256')
      .update([other.recipe_id, other.recipe_version_id, digest, target, other.task_id].join('\0')).digest('hex');
    const linkedKey = `local-recipe-upload-${scopedKey}`;
    assert.equal(seen[4].headers['idempotency-key'], linkedKey);
    assert.equal(seen[4].body.get('expected_latest_version_id'), null);
    assert.deepEqual(JSON.parse(seen[4].body.get('rubrics')), { criteria: [criterion], pass_threshold: 0.8 });
    const legacy = store.db.prepare(`UPDATE idempotency
      SET request=json_set(request, '$.expected_latest_version_id', ?)
      WHERE scope='recipe_cloud_upload_pending' AND key=?`).run(nextReceipt.recipe_version_id, other.recipe_id);
    assert.equal(legacy.changes, 1);
    replies[endpoint] = [200, linked];
    assert.deepEqual(await Promise.all([
      client.recipes_upsert({ task_id: other.task_id }), client.recipes_upsert(link),
    ]), [linked, linked]);
    assert.equal(seen[5].body.get('recipe_id'), target);
    for (const request of seen.slice(5)) {
      assert.equal(request.body.get('expected_latest_version_id'), null);
      assert.equal(request.body.get('rubrics'), seen[4].body.get('rubrics'));
      assert.equal(request.headers['idempotency-key'], linkedKey);
    }
    assert.deepEqual(Buffer.from(await seen[5].body.get('file').arrayBuffer()), frozen);
    const targetRecipe = await client.recipe_get(target);
    assert.equal(targetRecipe.active_version_id, linked.recipe_version_id);
    assert.equal(targetRecipe.selected_version?.provenance.rubrics_version_id, rubric.id);
    assert.equal((await client.rubrics_get(target, linked.recipe_version_id)).selected_version?.id, rubric.id);
    store.db.prepare("UPDATE versions SET data=json_remove(data, '$.provenance.rubrics_version_id') WHERE id=?")
      .run(linked.recipe_version_id);
    assert.equal((await client.rubrics_get(target, linked.recipe_version_id)).selected_version?.id, rubric.id);
    assert.deepEqual(readFileSync(join(data_dir, targetRecipe.storage_path, linked.recipe_version_id, 'resources/data.bin')), resourceBytes);
    assert.deepEqual(store.db.prepare('SELECT status FROM versions WHERE id=?').get(draft.id), { status: 'candidate' });
    const originalExecution = await client.execution_get(other.execution_id);
    assert.equal(originalExecution.recipe_id, other.recipe_id);
    assert.equal(originalExecution.recipe_version_id, other.recipe_version_id);
    assert.equal((await client.task_get(sibling.task_id)).recipe_id, sibling.recipe_id);
    assert.deepEqual((await client.task_get(other.task_id)).artifact, { ...linked, zip_path: other.recipe_zip_path });
    const linkedRequestCount = seen.length;
    await assert.rejects(client.recipes_upsert({
      task_id: sibling.task_id, recipe_id: target, idempotency_key: linkedKey,
    }), /idempotency key is already used/);
    assert.equal(seen.length, linkedRequestCount);

    const siblingReceipt = { recipe_id: 'recipe_independent', recipe_version_id: 'version_independent' };
    replies[endpoint] = [200, siblingReceipt];
    assert.deepEqual(await client.recipes_upsert({ task_id: sibling.task_id }), siblingReceipt);
    assert.equal((await client.task_get(sibling.task_id)).recipe_id, siblingReceipt.recipe_id);
    assert.deepEqual((await client.task_get(other.task_id)).artifact, { ...linked, zip_path: other.recipe_zip_path });
    const rekeyedOriginal = await client.recipe_get(siblingReceipt.recipe_id);
    rmSync(other.recipe_zip_path!);
    rmSync(join(data_dir, rekeyedOriginal.storage_path, siblingReceipt.recipe_version_id), { recursive: true });
    const pruned = await client.task_get(other.task_id);
    assert.equal(pruned.recipe_id, linked.recipe_id);
    assert.equal(pruned.recipe_version_id, linked.recipe_version_id);
    assert.equal(pruned.recipe_zip_path, null);
    assert.deepEqual(store.db.prepare('SELECT recipe_id,recipe_version_id,recipe_zip_path FROM recipes WHERE id=?').get(other.task_id), {
      ...linked, recipe_zip_path: null,
    });
    const historicalReceipt = store.db.prepare(`UPDATE idempotency
      SET request=json_set(request, '$.base_url', ?)
      WHERE scope='task_recipe_upload_receipt' AND key=?`).run(`${baseUrl}/api/v1`, other.task_id);
    assert.equal(historicalReceipt.changes, 1);
    await assert.rejects(client.recipes_upsert(link), /different arguments/);
    delete process.env.COSENS_RSI_BASE_URL;
    const offline = new RSIClient({ data_dir, config: null });
    const totalRequests = seen.length;
    try {
      assert.deepEqual(await offline.recipes_upsert(link), linked);
      await assert.rejects(offline.recipes_upsert({ ...link, recipe_id: siblingReceipt.recipe_id }), /different arguments/);
      await assert.rejects(offline.recipes_upsert({ ...link, idempotency_key: 'different' }), /different arguments/);
    } finally {
      offline.close();
    }
    assert.equal(seen.length, totalRequests);
  });
});

test('failed local ZIP upload retains a retry only for the same bytes and destination', async (t) => {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-local-zip-retry-'));
  t.after(() => rmSync(data_dir, { recursive: true, force: true }));
  const path = join(data_dir, 'RECIPE.md');
  const zip = join(data_dir, 'recipe.zip');
  const alternate = join(data_dir, 'alternate.zip');
  const mismatch = join(data_dir, 'mismatch.zip');
  const markdown = '---\nname: Report\ndescription: Generate the report\n---\nMake a report.\n';
  writeFileSync(path, markdown);
  const local = new RSIClient({ data_dir, config: null });
  const store = new Store(data_dir);
  t.after(() => { local.close(); store.close(); });
  const recipe = await seedRecipe(data_dir, path);
  writeFileSync(zip, buildRecipePackage(join(data_dir, recipe.storage_path, recipe.active_version_id!)));
  const archive = (content: string) => zipSync({
    'RECIPE.md': strToU8(content),
    'manifest.json': strToU8(JSON.stringify({ entrypoint: 'RECIPE.md', files: ['RECIPE.md'] })),
  }, { level: 0 });
  writeFileSync(alternate, archive(markdown));
  writeFileSync(mismatch, archive(markdown + 'Wrong version.\n'));
  const replies: Record<string, [number, unknown]> = {
    'POST /api/rsi/recipes_upsert': [422, { error: { code: 'invalid_request', message: 'ZIP invalid' } }],
  };
  await withService(replies, async (base_url, seen) => {
    const options = { base_url, api_key: 'k', local_recipe_id: recipe.id, local_recipe_version_id: recipe.active_version_id! };
    await assert.rejects(uploadLocalRecipe(store, mismatch, options), /match/i);
    assert.equal(seen.length, 0);
    await assert.rejects(uploadLocalRecipe(store, alternate, options), /ZIP invalid/);
    replies['POST /api/rsi/recipes_upsert'] = [503, { error: { code: 'unavailable', message: 'try again' } }];
    await assert.rejects(uploadLocalRecipe(store, zip, options), /try again/);
    assert.equal((await local.recipe_get(recipe.id)).id, recipe.id);
    await assert.rejects(uploadLocalRecipe(store, alternate, options), /another upload is pending/);
    await assert.rejects(uploadLocalRecipe(store, zip, { ...options, virtualUserId: 'vu_other' }), /another upload is pending/);
    await assert.rejects(uploadLocalRecipe(store, zip, { ...options, base_url: base_url + '/other' }), /another upload is pending/);
    await assert.rejects(uploadLocalRecipe(store, zip, { ...options, local_recipe_version_id: 'version_missing' }), /version does not belong/);
    assert.equal(seen.length, 2);
    const receipt = { recipe_id: 'recipe_cloud', recipe_version_id: 'version_cloud' };
    replies['POST /api/rsi/recipes_upsert'] = [200, receipt];
    assert.deepEqual(await uploadLocalRecipe(store, zip, { ...options, api_key: 'rotated-key' }), receipt);
    assert.equal(seen[2].headers['idempotency-key'], seen[1].headers['idempotency-key']);
    assert.equal(seen[2].headers.authorization, 'Bearer rotated-key');
    assert.equal((await local.recipe_get(recipe.id)).active_version_id, receipt.recipe_version_id);
    await assert.rejects(uploadLocalRecipe(store, zip, { ...options, virtualUserId: 'vu_other' }), /different arguments/);
  });
});

test('local upload rejects provisional versions and an approved low-score version retains its cloud receipt', async (t) => {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-local-candidate-'));
  const local = new RSIClient({
    data_dir, model_id: 'fixture', base_url: 'http://localhost:9/v1', api_key: 'fixture',
    config: { auto_start: false },
  });
  const store = new Store(data_dir);
  t.after(() => {
    store.close();
    local.close();
    rmSync(data_dir, { recursive: true, force: true });
  });
  const context_path = join(data_dir, 'context.md');
  writeFileSync(context_path, 'A task');
  const run = await local.execution_create({ evidence: { context_path, files: [] }, idempotency_key: 'candidate' });
  const recipe = store.get<Recipe>(run.recipe_id!, 'recipe');
  const version = store.tx(() => {
    const candidate = store.append(recipe, {
      name: 'Candidate', description: 'Draft for testing', instructions: 'Draft.',
    }, undefined, { execution_id: run.id });
    store.publishRecipeVersion(recipe.id, candidate.id);
    store.save<Execution>({
      ...store.get<Execution>(run.id, 'execution'),
      status: 'completed', recipe_version_id: candidate.id,
      result: { test_status: 'passed', provisional: true, published: true },
    });
    return candidate;
  });
  const zip = join(data_dir, 'candidate.zip');
  writeFileSync(zip, buildRecipePackage(join(data_dir, recipe.storage_path, version.id)));
  const provisional = await local.task_get(run.id);
  assert.equal(provisional.recipe_id, recipe.id);
  assert.equal(provisional.recipe_version_id, null);
  assert.equal(provisional.recipe_zip_path, null);
  assert.equal(provisional.artifact, null);
  await withService({}, async (base_url, seen) => {
    await assert.rejects(local.recipes_upsert({ task_id: run.id }), /has no approved Recipe version/);
    await assert.rejects(uploadLocalRecipe(store, zip, {
      base_url, api_key: 'k', local_recipe_id: recipe.id, local_recipe_version_id: version.id,
    }), /must be approved/);
    assert.equal(seen.length, 0);
  });
  store.tx(() => {
    store.save<Execution>({
      ...store.get<Execution>(run.id, 'execution'),
      result: { test_status: 'failed', provisional: false, published: true },
    });
  });
  const original = readFileSync(zip);
  const legacy = Buffer.concat([original, Buffer.from('x')]);
  legacy.writeUInt16LE(1, original.length - 2);
  writeFileSync(zip, legacy);
  const receipt = { recipe_id: 'recipe_cloud', recipe_version_id: 'version_cloud' };
  await withService({ 'POST /api/rsi/recipes_upsert': [200, receipt] }, async (base_url, seen) => {
    setTestEnv(t, 'COSENS_API_KEY', 'fixture-ambient-key');
    await assert.rejects(local.recipes_upsert({ task_id: run.id }), /config.headers/);
    assert.equal(seen.length, 0);
    assert.equal(store.db.prepare('SELECT 1 FROM idempotency WHERE scope=?')
      .get('recipe_cloud_upload_pending'), undefined);
    await uploadLocalRecipe(store, zip, {
      base_url, api_key: 'k', local_recipe_id: recipe.id, local_recipe_version_id: version.id,
    });
    delete process.env.COSENS_API_KEY;
    assert.deepEqual(await local.recipes_upsert({ task_id: run.id }), receipt);
    assert.equal(seen.length, 1);
  });
  const synced = await local.task_get(run.id);
  assert.equal(synced.recipe_id, receipt.recipe_id);
  assert.equal(synced.recipe_version_id, receipt.recipe_version_id);
  assert.equal(synced.recipe_zip_path, null);
  assert.equal(synced.artifact, null);
});

test('cloud create and append forward only an explicitly supplied original time', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-evidence-time-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const context_path = join(dir, 'context.txt');
  writeFileSync(context_path, 'synthetic');
  await withService({}, async (_baseUrl, seen) => {
    const client = new RSIClient({ mode: 'cloud', api_key: 'fixture' });
    for (const created_at of [undefined, '2026-11-23T09:00:00+08:00', '2026-11-23T09:00+08:00']) {
      const evidence = { context_path, files: [], ...(created_at === undefined ? {} : { created_at }) };
      await client.execution_create({ evidence, idempotency_key: 'first' });
      await client.execution_append_evidence('first', evidence);
      for (const request of seen.slice(-2)) {
        assert.equal(request.body.context.content, 'synthetic');
        assert.equal(request.body.created_at, created_at);
        assert.equal(Object.hasOwn(request.body, 'created_at'), created_at !== undefined);
      }
    }
  });
});

test('cloud append may omit an unchanged context', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-append-context-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const feedback = join(dir, 'feedback.md');
  writeFileSync(feedback, 'Keep it short.');
  await withService({}, async (_baseUrl, seen) => {
    const client = new RSIClient({ mode: 'cloud', api_key: 'fixture' });
    await client.execution_append_evidence('first', { files: [{ path: feedback, role: 'feedback' }] });
    assert.deepEqual(seen.at(-1)!.body, {
      files: [{ name: 'feedback.md', content: 'Keep it short.', encoding: 'utf-8', role: 'feedback' }],
    });
    const count = seen.length;
    await assert.rejects(client.execution_append_evidence('first', { files: [] }), /context_path or files/);
    await assert.rejects(
      client.execution_create({ evidence: { files: [] } as never, idempotency_key: 'second' }),
      /context_path/,
    );
    assert.equal(seen.length, count);
  });
});

test('cloud sends the time validated before reading the evidence files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-evidence-time-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const context_path = join(dir, 'context.txt');
  writeFileSync(context_path, 'synthetic');
  await withService({}, async (_baseUrl, seen) => {
    const client = new RSIClient({ mode: 'cloud', api_key: 'fixture' });
    const initial = '2026-11-23T09:00:00Z';
    const evidence = { context_path, files: [], created_at: initial };
    const created = client.execution_create({ evidence, idempotency_key: 'first' });
    evidence.created_at = 'not a timestamp';
    await created;
    evidence.created_at = initial;
    const appended = client.execution_append_evidence('first', evidence);
    evidence.created_at = '2026-11-23T10:00:00Z';
    await appended;
    assert.deepEqual(seen.map((request) => request.body.created_at), [initial, initial]);
  });
});

test('cloud rejects invalid evidence times before sending a request', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-evidence-time-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const context_path = join(dir, 'context.txt');
  writeFileSync(context_path, 'synthetic');
  await withService({}, async (_baseUrl, seen) => {
    const client = new RSIClient({ mode: 'cloud', api_key: 'fixture' });
    for (const created_at of [
      '20261123', '2026-11-23T09:00:00', '2026-02-30T09:00:00Z',
      '0000-01-01T00:00:00Z', '0000-12-31T23:30:00-01:00',
      '0001-01-01T00:00:00+01:00', '9999-12-31T23:59:00-01:00',
    ]) {
      const evidence = { context_path, files: [], created_at };
      const invalidTime = (error: unknown) => error instanceof Error && error.message.includes('created_at');
      await assert.rejects(client.execution_create({ evidence, idempotency_key: 'first' }), invalidTime);
      await assert.rejects(client.execution_append_evidence('first', evidence), invalidTime);
    }
    assert.equal(seen.length, 0);
  });
});

test('cloud material issues survive 422 responses', async () => {
  const issues = [{ reason: 'file_too_large', name: 'pic.png', actual: 9, limit: 8 }];
  await withService({
    'GET /api/rsi/executions/rejected': [422, { error: { code: 'invalid_request', message: 'oversize', issues } }],
  }, async () => {
    const cloud = new CloudClient({ api_key: 'fixture' });
    await assert.rejects(cloud.execution_get('rejected'), { status: 422, issues });
  });
});
