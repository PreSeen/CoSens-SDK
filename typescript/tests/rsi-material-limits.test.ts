import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, truncateSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RSIClient, RSIError } from '../src/rsi/index.js';
import { Store } from '../src/rsi/store.js';
import { parseStoredLocalConfig } from '../src/rsi/models.js';
import type { Material, Execution } from '../src/rsi/models.js';

const MiB = 1024 * 1024;
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-limits-'));
  const data_dir = join(dir, 'db');
  const context_path = join(dir, 'context.json');
  const path = join(dir, 'image.png');
  writeFileSync(context_path, '{}');
  writeFileSync(path, 'data');
  const client = new RSIClient({
    data_dir, model_id: 'offline', base_url: 'http://127.0.0.1:1/v1', api_key: 'test',
    config: { auto_start: false },
  });
  t.after(() => { client.close(); rmSync(dir, { recursive: true, force: true }); });
  return { client, data_dir, context_path, path, dir };
}

test('preflight reports both per-file and aggregate issues without snapshots', async t => {
  const { client, data_dir, path, context_path } = fixture(t);
  truncateSync(path, 20 * MiB + 1);
  const evidence = { context_path, files: Array(4).fill({ path, role: 'input' }) };
  const result = client.preflight_materials(evidence);
  assert.equal(result.context_bytes, 2);
  assert.equal(result.attachment_bytes, 4 * (20 * MiB + 1));
  assert.equal(result.issues.length, 5);
  assert.equal(result.issues[0].name, 'image.png');
  assert.equal(result.issues.at(-1)?.reason, 'bundle_too_large');
  await assert.rejects(client.execution_create({ evidence, idempotency_key: 'reject' }), error => {
    assert.ok(error instanceof RSIError);
    assert.equal(error.code, 'invalid_argument');
    assert.deepEqual(error.issues, result.issues);
    return true;
  });
  assert.equal(existsSync(join(data_dir, 'materials')), false);
  assert.equal((await client.task_list()).length, 0);
});

test('input and artifact at the default boundary, frozen bytes and idempotent retries', async t => {
  const { client, dir, data_dir, path, context_path } = fixture(t);
  const output = join(dir, 'out.bin');
  truncateSync(path, 20 * MiB);
  writeFileSync(output, Buffer.alloc(12 * MiB, 23));
  truncateSync(context_path, 5 * MiB);
  const files = [{ path, role: 'input' as const }, { path: output, role: 'artifact' as const }];
  const request = { evidence: { context_path, files }, idempotency_key: 'key' };
  assert.deepEqual(client.preflight_materials(request.evidence), {
    attachment_count: 2, attachment_bytes: 32 * MiB, context_bytes: 5 * MiB, issues: [],
  });
  const first = await client.execution_create(request);
  assert.equal(first.status, 'queued');
  truncateSync(path, 20 * MiB + 1);
  assert.equal((await client.execution_create(request)).id, first.id);
  await assert.rejects(client.execution_create({ ...request, idempotency_key: 'new' }), RSIError);
  assert.equal((await client.task_list()).length, 1);
  const store = new Store(data_dir);
  try {
    const saved = store.get<Execution>(first.id, 'execution');
    assert.ok(!('max_input_file_bytes' in saved.runtime_config));
    assert.deepEqual(parseStoredLocalConfig({ ...saved.runtime_config, max_input_file_bytes: 4 * MiB }),
      saved.runtime_config);
    assert.equal(saved.runtime_config.max_file_bytes, 4 * MiB);
    assert.equal(saved.runtime_config.max_bundle_bytes, 32 * MiB);
    const material = store.get<Material>(saved.material_ids[0], 'material');
    assert.equal(readFileSync(material.files[1].snapshot).length, 20 * MiB);
  } finally { store.close(); }
});

test('one local file can reach 20 MiB regardless of the remaining batch budget', async t => {
  const { client, path, context_path } = fixture(t);
  for (const role of ['input', 'artifact'] as const) {
    const evidence = { context_path, files: [{ path, role }] };
    truncateSync(path, 20 * MiB);
    assert.deepEqual(client.preflight_materials(evidence).issues, []);
    truncateSync(path, 20 * MiB + 1);
    const issues = [{ reason: 'file_too_large', index: 1, name: 'image.png',
      role, actual: 20 * MiB + 1, limit: 20 * MiB }];
    assert.deepEqual(client.preflight_materials(evidence).issues, issues);
    await assert.rejects(client.execution_create({ evidence, idempotency_key: role }), (e: RSIError) => {
      assert.deepEqual(e.issues, issues);
      return true;
    });
  }
});

test('ordinary files, text and resolved recipe count keep original limits', async t => {
  const { client, path, context_path } = fixture(t);
  truncateSync(path, 4 * MiB + 1);
  for (const role of ['recipe','reference','feedback'] as const) {
    const { issues } = client.preflight_materials({ files: [{ path, role }] });
    assert.equal(issues[0].limit, 4 * MiB);
  }
  const input_text = '汉'.repeat(1_400_000);
  assert.equal(client.preflight_materials({ context_path, input_text }).issues[0].actual, 4_200_000);
  await assert.rejects(client.execution_create({ evidence: { context_path,
    files: Array(1000).fill({ path, role: 'input' }) }, recipe_reference: { path }, idempotency_key: 'count',
  }), (e: RSIError) => e.issues?.[0].reason === 'too_many_files');
  assert.equal(client.preflight_materials({ files: Array(1000).fill({ path: context_path }) }).attachment_count, 1000);
});

test('missing material does not disclose parent directories or create tasks', async t => {
  const { client, path, context_path } = fixture(t);
  rmSync(path);
  await assert.rejects(client.execution_create({
    evidence: { context_path, files: [{ path, role: 'input' }] }, idempotency_key: 'missing',
  }), (e: RSIError) => {
    assert.deepEqual(e.issues, [{ reason: 'file_unavailable', name: 'image.png', role: 'input', index: 1 }]);
    return true;
  });
  assert.equal((await client.task_list()).length, 0);
});

test('8.89 MiB in a 28 MiB batch, append after reopening and one-byte overflow', async t => {
  const { client, data_dir, context_path, path, dir } = fixture(t);
  const second = join(dir, 'output.bin');
  const imageBytes = Math.round(8.89 * MiB);
  truncateSync(path, imageBytes);
  writeFileSync(second, '');
  truncateSync(second, 28 * MiB - imageBytes);
  const files = [{ path, role: 'input' as const }, { path: second, role: 'artifact' as const }];
  const evidence = { context_path, files };
  assert.equal(client.preflight_materials(evidence).attachment_bytes, 28 * MiB);
  const run = await client.execution_create({ evidence, idempotency_key: 'delivery' });
  const reader = new RSIClient({
    data_dir, model_id: 'offline', base_url: 'http://127.0.0.1:1/v1', api_key: 'test',
    config: { auto_start: false },
  });
  try {
    const updated = await reader.execution_append_evidence(run.id, { files: [files[0]] });
    assert.equal(updated.input_revision, run.input_revision + 1);
  } finally { reader.close(); }
  truncateSync(path, 20 * MiB);
  truncateSync(second, 12 * MiB + 1);
  assert.deepEqual(client.preflight_materials(evidence).issues, [
    { reason: 'bundle_too_large', actual: 32 * MiB + 1, limit: 32 * MiB },
  ]);
  assert.throws(() => new RSIClient({
    data_dir, model_id: 'test', base_url: 'http://127.0.0.1:1/v1', api_key: 'test',
    // @ts-expect-error The removed option is also rejected at runtime.
    config: { max_input_file_bytes: 20 * MiB },
  }));
});


test('preflight and streamed snapshots retain JSON contracts and episode IDs', async t => {
  const { client, path, context_path } = fixture(t);
  writeFileSync(path, ' '.repeat(5 * MiB) + '{}');
  const file = { path, role: 'artifact' as const, verify_json_as: 'out.json' };
  const evidence = { context_path, episode_uuids: ['ep-a'], files: [file] };
  const report = client.preflight_materials(evidence);
  assert.equal(report.attachment_bytes, 5 * MiB + 2);
  assert.deepEqual(report.issues, []);
  assert.throws(() => client.preflight_materials({ ...evidence, files: [file, file] }), /duplicate verify_json_as/);
  await client.execution_create({ evidence, idempotency_key: 'stream' });
  writeFileSync(path, 'invalid');
  await assert.rejects(client.execution_create({ evidence, idempotency_key: 'invalid' }), /valid UTF-8 JSON/);
});
