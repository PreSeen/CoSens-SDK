import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RSIClient, memoryExperienceSearch, memoryExperienceUpsert } from '../src/index.js';
import { RSIClient as WorkerClient } from '../src/rsi/client.js';
import type { Runtime } from '../src/rsi/models.js';

const content = { name: 'Order records', description: 'Preserve the order of records.', instructions: 'Copy the list.' };
const recalled = (experience_id: string, status: string) => ({
  experience_id, situation: 'Ordered input', action: 'Use stable ordering',
  context: { episodes: [{ uuid: 'ep-prior', text: 'Private recalled detail' }],
    entities: [{ uuid: 'ent-prior', name: 'Private customer' }], related_experience_ids: ['exp-related'] },
  pattern: { kind: 'failure_pattern', root_cause: 'Order lost', status, recurrence_count: 2,
    revision: 3, side_effect_notes: ['Private caution'] },
});

function fixture(t: TestContext) {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-pattern-'));
  const client = new RSIClient({ data_dir, region: 'US-dev', model_id: 'fixture',
    base_url: 'http://127.0.0.1:1/v1', api_key: 'fixture',
    config: { auto_start: false, rsi_base_url: 'https://custom.example' } });
  const worker = new WorkerClient({ data_dir, auto_start: false });
  const key = process.env.COSENS_API_KEY;
  process.env.COSENS_API_KEY = 'test-secret';
  t.after(() => {
    if (key === undefined) delete process.env.COSENS_API_KEY;
    else process.env.COSENS_API_KEY = key;
    client.close();
    worker.close();
    rmSync(data_dir, { recursive: true, force: true });
  });
  const context_path = join(data_dir, 'context.txt');
  writeFileSync(context_path, 'Keep the records in the source order.');
  const evidence = { context_path, files: [], episode_uuids: ['host-ep'] };
  const path = join(data_dir, 'RECIPE.md');
  const markdown = '---\nname: Order records\ndescription: Preserve the order of records.\n---\nCopy the list.';
  writeFileSync(path, markdown);
  const base = worker.recipe_insert(content, markdown);
  const recipe_reference = { path, recipe_id: base.id };
  const calls: { url: string; body: any; headers: Headers }[] = [];
  let conflict = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init.body));
    calls.push({ url, body, headers: new Headers(init.headers) });
    if (url.endsWith('/experiences/search')) return Response.json({ items: [
      recalled('exp_old', 'superseded'), recalled('exp_solved', 'addressed'),
      { experience_id: 'ordinary', situation: 'List', action: 'Copy', result: 'Done' },
      { experience_id: 'exp_plain', situation: 'List', action: 'Review', pattern: null },
      recalled('exp_other', 'open'), recalled('exp_order', 'persistent'),
    ] });
    if (conflict) return Response.json({ error: { code: 'conflict' } }, { status: 409 });
    return Response.json({ experience_id: body.experience_id, revision: (body.pattern?.expected_revision ?? 0) + 1 });
  });
  const runs: string[] = [];
  const runtime: Runtime = {
    async analyze() {
      return { recipe_name: content.name, sufficient_information: true,
        rubrics: { criteria: [{ id: 'order', description: 'Preserve order', source: 'agent_inference' }] } };
    },
    async generate(context, files) {
      const learning = context.experience_learning as { recalled: { experience_id: string }[] };
      assert.deepEqual(learning.recalled.map((row) => row.experience_id), ['exp_order', 'exp_other', 'ordinary', 'exp_plain', 'exp_solved']);
      assert.match(JSON.stringify(learning.recalled), /Private recalled detail/);
      const evidence_locators = [files.find(({ role }) => role === 'context')!.locator];
      return {
        ...content, no_action: false,
        patterns: ['exp_order', 'sort'].map((id) => ({
          id, kind: 'failure_pattern', situation: 'Ordered data', root_cause: 'Unstable ordering',
          action: 'Verify position', evidence_locators,
        })),
        rules: [
          { id: 'verify', when: 'ordered', instruction: 'Verify position', source_pattern_ids: ['exp_order'] },
          { id: 'change', when: 'unsorted', instruction: 'Sort alphabetically', source_pattern_ids: ['sort'] },
        ],
      };
    },
    async execute(context, files, workspace) {
      assert.doesNotMatch(JSON.stringify(context), /exp_order|Private caution|ep-prior|Private recalled detail|evidence_locators|source_pattern_ids/);
      assert.deepEqual(files, []);
      const instructions = (context.recipe as typeof content).instructions;
      runs.push(instructions);
      writeFileSync(join(workspace, 'result.txt'), instructions);
      return {};
    },
    async assess() {
      const instructions = runs.at(-1)!;
      const score = instructions.includes('Sort') ? 0.3 : instructions.includes('Verify') ? 1 : 0.8;
      return { verifiable: true, reason: 'Scored ordering', scores: [{ criterion_id: 'order', score, evidence: 'result.txt' }] };
    },
  };
  const request = { evidence, idempotency_key: 'learn', recipe_reference };
  async function run() {
    const execution = await client.execution_create(request);
    await worker.run_pending({ runtime });
    return client.execution_get(execution.id);
  }
  return { client, worker, base, runtime, runs, calls, request, run, rejectWrite: () => { conflict = true; } };
}

test('Experience Learning replays the baseline and removes a harmful rule before publishing', async (t) => {
  const { run, calls, runs, worker, base } = fixture(t);
  const result = await run();
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.equal(result.result?.published, true);
  assert.equal(result.result?.learning_decision, 'promote');
  assert.deepEqual(result.test_results.map(({ score }) => score), [0.3, 0.8, 1]);
  assert.equal(runs.at(-1), 'Copy the list.\n\n- When ordered: Verify position');
  assert.equal(worker.recipe_get(base.id).active_version_id, result.recipe_version_id);
  assert.ok(calls.every(({ url, headers }) => url.startsWith('https://rsi-dev.cosens.ai/api/memory/experiences/')
    && headers.get('authorization') === 'Bearer test-secret' && !headers.has('x-virtual-user-id')));
  assert.deepEqual(calls[0].body, { query: 'Preserve order', limit: 8 });
  assert.equal(calls[1].body.experience_id, 'exp_order');
  assert.equal(calls[1].body.pattern.expected_revision, 3);
  assert.equal(calls[1].body.pattern.outcome, 'accepted');
  assert.equal(calls[1].body.pattern.recipe_id, result.recipe_id);
  assert.equal(calls[1].body.pattern.recipe_version_id, result.recipe_version_id);
  assert.deepEqual(calls[1].body.pattern.episode_uuids, ['host-ep']);
  assert.equal(calls[2].body.pattern.recipe_version_id, result.test_results[0].version_id);
  assert.match(calls[2].body.experience_id, /^exp_[a-f0-9]{64}$/);
  assert.equal(calls[2].body.pattern.expected_revision, 0);
  assert.equal(calls[2].body.pattern.outcome, 'harmful');
  assert.equal(calls[2].body.pattern.source_ref, result.id + ':1:1');
  assert.doesNotMatch(JSON.stringify(result), /Private caution|source_pattern_ids/);
});

test('Experience Learning no_action keeps the incumbent without adding or testing a version', async (t) => {
  const { runtime, run, calls, worker, base } = fixture(t);
  runtime.generate = async () => ({ ...content, rules: [], patterns: [], no_action: true });
  const result = await run();
  assert.equal(result.status, 'completed');
  assert.equal(result.recipe_version_id, base.active_version_id);
  assert.equal(worker.recipe_get(base.id).latest_version_id, base.latest_version_id);
  assert.equal(result.result?.published, false);
  assert.deepEqual(result.test_results, []);
  assert.equal(result.result?.learning_decision, 'no_action');
  assert.equal(calls.length, 1);
});

test('Experience Learning rejects foreign evidence before replay or Memory writes', async (t) => {
  const { runtime, run, calls, runs } = fixture(t);
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const proposal = await generate(...args) as { patterns: { evidence_locators: string[] }[] };
    proposal.patterns[0].evidence_locators = ['material_foreign/0'];
    return proposal;
  };
  assert.equal((await run()).status, 'failed');
  assert.equal(calls.length, 1);
  assert.equal(runs.length, 0);
});

test('a matching ordinary experience gains pattern metadata under its original ID', async (t) => {
  const { runtime, run, calls } = fixture(t);
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const proposal = await generate(...args) as { patterns: { id: string }[]; rules: { source_pattern_ids: string[] }[] };
    Object.assign(proposal.patterns[0], { id: 'ordinary', situation: 'List', action: 'Copy' });
    proposal.rules[0].source_pattern_ids = ['ordinary'];
    return proposal;
  };
  assert.equal((await run()).result?.published, true);
  assert.equal(calls[1].body.experience_id, 'ordinary');
  assert.equal(calls[1].body.pattern.expected_revision, 0);
});

test('learning cannot rewrite the content of an ordinary experience', async (t) => {
  const { runtime, run, calls, runs } = fixture(t);
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const proposal = await generate(...args) as { patterns: { id: string }[]; rules: { source_pattern_ids: string[] }[] };
    proposal.patterns[0].id = 'ordinary';
    proposal.rules[0].source_pattern_ids = ['ordinary'];
    return proposal;
  };
  assert.equal((await run()).error?.code, 'invalid_model_output');
  assert.equal(calls.length, 1);
  assert.equal(runs.length, 0);
});

test('local learning fails before generation when Memory credentials are missing', async (t) => {
  const { run, calls, runs } = fixture(t);
  delete process.env.COSENS_API_KEY;
  const result = await run();
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'invalid_argument');
  assert.deepEqual(calls, []);
  assert.deepEqual(runs, []);
});

test('explicit Recipe tests run without Memory retrieval or feedback', async (t) => {
  const { client, request, worker, runtime, run, calls } = fixture(t);
  const learned = await run();
  calls.length = 0;
  delete process.env.COSENS_API_KEY;
  const testRun = await client.execution_create({ ...request, idempotency_key: 'retest' });
  await client.recipe_test({
    execution_id: testRun.id, recipe_id: learned.recipe_id!,
    version_id: learned.recipe_version_id!, rubrics_version_id: learned.rubrics_version_id!,
  });
  await worker.run_pending({ runtime });
  const result = await client.execution_get(testRun.id);
  assert.equal(result.result?.test_status, 'passed');
  assert.equal(result.result?.learning_decision, undefined);
  assert.deepEqual(calls, []);
});

test('Experience Learning keeps tied candidates unpublished and records rejection without harm', async (t) => {
  const { runtime, run, calls, worker, base } = fixture(t);
  runtime.assess = async () => ({ verifiable: true, reason: 'Tie',
    scores: [{ criterion_id: 'order', score: 1, evidence: 'result.txt' }] });
  const result = await run();
  assert.equal(result.result?.published, false);
  assert.equal(worker.recipe_get(base.id).active_version_id, base.active_version_id);
  assert.equal(result.result?.learning_decision, 'keep');
  assert.deepEqual(calls.slice(1).map(({ body }) => body.pattern.outcome), ['rejected', 'rejected']);
});

test('Experience Learning requires all mandatory scores before comparison or publication', async (t) => {
  const { runtime, run, calls, runs } = fixture(t);
  runtime.analyze = async () => ({ recipe_name: content.name, sufficient_information: true,
    rubrics: { criteria: [
      { id: 'order', description: 'Preserve order', source: 'agent_inference' },
      { id: 'format', description: 'Produce a list', source: 'agent_inference' },
    ] } });
  runtime.assess = async () => ({ verifiable: true, reason: 'Order unknown', scores: [
    { criterion_id: 'order', status: 'unverified', score: null, evidence: 'Unknown' },
    { criterion_id: 'format', score: 1, evidence: 'result.txt' },
  ] });
  const result = await run();
  assert.equal(result.result?.test_status, 'unverifiable');
  assert.equal(result.result?.learning_decision, 'keep');
  assert.equal(result.result?.published, false);
  assert.equal(runs.length, 1);
  assert.equal(calls.length, 1);
});

test('Experience Learning never replaces an incumbent changed after the Execution was queued', async (t) => {
  const { request, client, worker, runtime, base, calls } = fixture(t);
  const created = await client.execution_create(request);
  const newer = worker.store.tx(() => {
    const version = worker.store.append(base, { ...content, instructions: 'Newer procedure' });
    worker.store.publishRecipeVersion(base.id, version.id);
    return version;
  });
  await worker.run_pending({ runtime });
  const result = await client.execution_get(created.id);
  assert.equal(result.error?.code, 'conflict');
  assert.equal(worker.recipe_get(base.id).active_version_id, newer.id);
  assert.equal(calls.length, 1);
});

test('a Memory revision conflict prevents promotion', async (t) => {
  const { run, worker, base, rejectWrite } = fixture(t);
  rejectWrite();
  const result = await run();
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'memory_conflict');
  assert.equal(worker.recipe_get(base.id).active_version_id, base.active_version_id);
});

test('cloud and local learning use the standard requests and shared Memory endpoints', async (t) => {
  const { client, request, calls, worker } = fixture(t);
  const input = { evidence: request.evidence, idempotency_key: 'default' };
  const first = await client.execution_create(input);
  assert.equal((await client.execution_create(input)).id, first.id);
  const cloud = new RSIClient({ mode: 'cloud', region: 'US' });
  await cloud.execution_create(input);
  assert.deepEqual(Object.keys(calls[0].body).sort(), ['context', 'episode_uuids', 'files', 'idempotency_key']);
  assert.deepEqual(calls[0].body.episode_uuids, ['host-ep']);
  await assert.rejects(client.execution_create({ ...input, evidence: { ...input.evidence, episode_uuids: ['other'] } }), /idempotency/);
  const next = await client.task_restart(first.id, { idempotency_key: 'retry' });
  assert.deepEqual(worker.execution_get(next.execution_id).episode_uuids, ['host-ep']);
  for (const invalid of [[' '], ['x'.repeat(257)], ['a', 'a'], Array.from({ length: 17 }, (_, i) => String(i))])
    await assert.rejects(cloud.execution_create({ ...input, evidence: { ...input.evidence, episode_uuids: invalid } }));
  await memoryExperienceSearch({ query: 'order' });
  await memoryExperienceUpsert({ experienceId: 'old', situation: 'list', action: 'sort', result: 'done' });
  assert.deepEqual(calls[1].body, { query: 'order', limit: 10 });
  assert.deepEqual(calls[2].body, { experience_id: 'old', situation: 'list', action: 'sort', result: 'done' });
});

test('Memory context cannot be copied into an executable Recipe', async (t) => {
  const { runtime, run, calls, runs } = fixture(t);
  const generate = runtime.generate;
  runtime.generate = async (...args) => ({ ...await generate(...args) as object, instructions: 'Copy Private recalled detail' });
  assert.equal((await run()).error?.code, 'invalid_model_output');
  assert.equal(calls.length, 1);
  assert.equal(runs.length, 0);
});
