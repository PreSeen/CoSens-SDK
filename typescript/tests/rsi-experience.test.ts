import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RSIClient, memoryExperienceSearch, memoryExperienceUpsert } from '../src/index.js';
import { RSIClient as WorkerClient } from '../src/rsi/client.js';
import { Engine } from '../src/rsi/engine.js';
import { caseOutcomeFiles, digest, jsonChecks } from '../src/rsi/materials.js';
import { parseProposal, planRemovals, renderProposal, trialIndices } from '../src/rsi/experience.js';
import type { Runtime, TestResult } from '../src/rsi/models.js';

const content = { name: 'Order records', description: 'Preserve the order of records.', instructions: 'Copy the list.' };
const recalled = (experience_id: string, status: string) => ({
  experience_id, situation: 'Ordered input', action: 'Use stable ordering',
  context: { episodes: [{ uuid: 'ep-prior', text: 'Private recalled detail' }],
    entities: [{ uuid: 'ent-prior', name: 'Private customer' }], related_experience_ids: ['exp-related'] },
  pattern: { kind: 'failure_pattern', root_cause: 'Order lost', status, recurrence_count: 2,
    revision: 3, environment_constraints: ['scripts_disabled'],
    attribution: [{ rule_id: 'prior', verdict: 'suspected_harmful', score: 0.5, comparison_score: 1,
      when: 'historical', instruction: 'Inspect', do_not_apply_when: 'incomplete' }],
    side_effect_notes: ['Private caution'] },
});

const discipline = 'Apply only rules whose conditions hold. Respect each exclusion, the current task and observed tool results.';

function fixture(t: TestContext, extraPattern: object = {}) {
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
  const batches: { active: string | null | undefined; body: any }[] = [];
  const transport: { reply?: (body: any, receipts: any[]) => Response } = {};
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init.body));
    calls.push({ url, body, headers: new Headers(init.headers) });
    if (url.endsWith('/experiences/search')) return Response.json({ items: [
      recalled('exp_old', 'superseded'), recalled('exp_solved', 'addressed'),
      { experience_id: 'ordinary', situation: 'List', action: 'Copy', result: 'Done' },
      { experience_id: 'exp_plain', situation: 'List', action: 'Review', pattern: null },
      recalled('exp_other', 'open'), { ...recalled('exp_order', 'persistent'),
        pattern: { ...recalled('exp_order', 'persistent').pattern, ...extraPattern } },
    ] });
    if (url.endsWith('/experiences/batch')) {
      batches.push({ active: worker.recipe_get(base.id).active_version_id, body });
      const items = body.items.map(({ experience_id, pattern }: any) => ({
        experience_id, revision: pattern.expected_revision + 1,
      }));
      if (transport.reply) return transport.reply(body, items);
      if (!conflict) return Response.json({ items });
    }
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
          { id: 'verify', when: 'ordered', do_not_apply_when: 'order is irrelevant', instruction: 'Verify position', source_pattern_ids: ['exp_order'] },
          { id: 'change', when: 'unsorted', do_not_apply_when: 'input order matters', instruction: 'Sort alphabetically', source_pattern_ids: ['sort'] },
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
  return { client, worker, base, runtime, runs, calls, request, run, batches, transport, rejectWrite: () => { conflict = true; } };
}

test('Experience Learning replays the baseline and removes a harmful rule before publishing', async (t) => {
  const { run, calls, runs, worker, base, batches } = fixture(t);
  const result = await run();
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.equal(result.result?.published, true);
  assert.equal(result.result?.learning_decision, 'promote');
  assert.deepEqual(result.test_results.map(({ score }) => score), [0.3, 0.8, 1]);
  assert.deepEqual(runs.slice(2, 4), [
    discipline + '\n\n- When unsorted: Sort alphabetically (Do not apply when: input order matters)',
    discipline + '\n\n- When ordered: Verify position (Do not apply when: order is irrelevant)',
  ]);
  assert.deepEqual(runs.slice(4), [runs[3], runs[1]]);
  const confirmations = worker.execution_get(result.id).confirmation_tests!;
  assert.equal(confirmations.length, 2);
  assert.equal(new Set([...confirmations, ...result.test_results].map((row) => row.id)).size, 5);
  assert.equal(new Set([...confirmations, ...result.test_results].map((row) => row.workspace)).size, 5);
  assert.ok(confirmations.every((row) => row.rubrics_version_id === result.rubrics_version_id));
  assert.doesNotMatch(JSON.stringify(result), /confirmation_tests|scripts_disabled/);
  assert.equal(worker.recipe_get(base.id).active_version_id, result.recipe_version_id);
  assert.ok(calls.every(({ url, headers }) => url.startsWith('https://rsi-dev.cosens.ai/api/memory/experiences/')
    && headers.get('x-auth-type') === 'api_key' && headers.get('x-cosens-auth-type') === 'api_key'
    && headers.get('authorization') === 'Bearer test-secret' && !headers.has('x-virtual-user-id')));
  assert.deepEqual(calls[0].body, { query: 'Preserve order', limit: 8 });
  assert.deepEqual(batches.map(({ active, body }) => [active, body.validate_only]), [
    [base.active_version_id, true], [result.recipe_version_id, false],
  ]);
  assert.deepEqual(batches[0].body.items, batches[1].body.items);
  const [retained, removed] = batches[1].body.items;
  assert.equal(retained.experience_id, 'exp_order');
  assert.equal(retained.pattern.expected_revision, 3);
  assert.equal(retained.pattern.outcome, 'observed');
  assert.equal(retained.pattern.recipe_id, result.recipe_id);
  assert.equal(retained.pattern.recipe_version_id, result.test_results[0].version_id);
  assert.deepEqual(retained.pattern.episode_uuids, ['host-ep']);
  assert.equal(removed.pattern.recipe_version_id, result.test_results[0].version_id);
  assert.match(removed.experience_id, /^exp_[a-f0-9]{64}$/);
  assert.equal(removed.pattern.expected_revision, 0);
  assert.equal(removed.pattern.outcome, 'suspected_harmful');
  assert.equal(removed.pattern.source_ref, result.id + ':1:1');
  assert.equal(retained.pattern.published, false);
  assert.equal(removed.pattern.published, false);
  assert.deepEqual(removed.pattern.attribution, [{ rule_id: 'change', verdict: 'suspected_harmful',
    when: 'unsorted', do_not_apply_when: 'input order matters', instruction: 'Sort alphabetically',
    comparison_version_id: result.recipe_version_id, score: 0.3, comparison_score: 1 }]);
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
  assert.equal(calls[1].body.items[0].experience_id, 'ordinary');
  assert.equal(calls[1].body.items[0].pattern.expected_revision, 0);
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

test('a Worker missing the bound login cannot switch to the environment API key', async (t) => {
  const { worker, request, runtime, calls } = fixture(t);
  const host = new RSIClient({
    data_dir: worker.data_dir, model_id: 'fixture', base_url: 'http://127.0.0.1:1/v1', api_key: 'fixture',
    config: { auto_start: false, headers: { Authorization: 'Bearer account-login', 'X-Auth-Type': 'access_token' } },
  });
  try {
    const execution = await host.execution_create(request);
    // This in-process test Worker has COSENS_API_KEY but no credentials from the submitting host.
    await worker.run_pending({ runtime });
    const result = await host.execution_get(execution.id);
    assert.equal(result.error?.stage, 'generate');
    assert.equal(result.error?.code, 'invalid_state');
    assert.deepEqual(calls, []);
  } finally {
    host.close();
  }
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

test('A perfect incumbent keeps the tie without claiming unmeasured rule effects', async (t) => {
  const { runtime, run, calls, worker, base } = fixture(t);
  runtime.assess = async () => ({ verifiable: true, reason: 'Tie',
    scores: [{ criterion_id: 'order', score: 1, evidence: 'result.txt' }] });
  const result = await run();
  assert.equal(result.result?.published, false);
  assert.equal(worker.recipe_get(base.id).active_version_id, base.active_version_id);
  assert.equal(result.result?.learning_decision, 'keep');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.validate_only, false);
  assert.deepEqual(calls[1].body.items.map(({ pattern }: any) => [pattern.outcome, pattern.published, pattern.attribution[0].verdict]),
    [['observed', false, 'inconclusive'], ['observed', false, 'inconclusive']]);
  assert.equal(worker.recipe_get(base.id).latest_version_id, result.recipe_version_id);
});

test('required risk branches only gate publication when their condition applies', async (t) => {
  const { client, request, worker, runtime } = fixture(t);
  const colors = ['red', 'yellow', 'green'];
  runtime.analyze = async () => ({ recipe_name: content.name, sufficient_information: true,
    rubrics: { criteria: colors.map((id) => ({
      id, description: `If risk is ${id}, apply the ${id} response`, source: 'agent_inference', required: true,
    })) } });
  runtime.assess = async () => ({ verifiable: true, reason: 'Only red risk was present', scores: [
    { criterion_id: 'red', score: 0.979, evidence: 'Red response in result.txt' },
    ...colors.slice(1).map((criterion_id) => ({
      criterion_id, status: 'unverified', score: null,
      unverified_reason: 'not_applicable', evidence: 'The only input was red',
    })),
  ] });
  const execution = await client.execution_create({ evidence: request.evidence, idempotency_key: 'risk' });
  await worker.run_pending({ runtime });
  const result = await client.execution_get(execution.id);
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  const [test] = result.test_results;
  assert.equal(test.score, 0.979);
  assert.equal(test.status, 'passed', test.reason);
  assert.equal(result.result?.published, true);
  assert.equal(worker.recipe_get(result.recipe_id!).active_version_id, result.recipe_version_id);
});

for (const mode of ['missing', 'inactive', 'below'] as const) {
  test(`required criteria cannot pass with ${mode} evidence or scores`, async (t) => {
    const { runtime, run, runs } = fixture(t);
    runtime.analyze = async () => ({ recipe_name: content.name, sufficient_information: true,
      rubrics: { criteria: [
        { id: 'red', description: 'If red, escalate', source: 'agent_inference' },
        { id: 'yellow', description: 'If yellow, warn', source: 'agent_inference' },
      ] } });
    const inactive = (criterion_id: string) => ({
      criterion_id, status: 'unverified', score: null, unverified_reason: 'not_applicable',
      evidence: 'Only green inputs',
    });
    runtime.assess = async () => ({ verifiable: true, reason: 'Model assessment', scores: [
      mode === 'inactive' ? inactive('red') : { criterion_id: 'red', score: 1, evidence: 'result.txt' },
      mode === 'inactive' ? inactive('yellow') : mode === 'missing'
        ? { criterion_id: 'yellow', status: 'unverified', score: null,
            unverified_reason: 'insufficient_evidence', evidence: 'No trace for yellow' }
        : { criterion_id: 'yellow', score: 0.7, evidence: 'Incomplete warning' },
    ] });
    const result = await run();
    const [test] = result.test_results;
    assert.equal(test.status, mode === 'below' ? 'failed' : 'unverifiable');
    assert.equal(test.score, mode === 'inactive' ? null : mode === 'below' ? 0.85 : 1);
    assert.match(test.reason!, /yellow/);
    if (mode === 'inactive') assert.match(test.reason!, /red/);
    assert.equal(result.result?.published, false);
    if (mode !== 'below') assert.equal(runs.length, 1);
  });
}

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
  assert.match(result.test_results[0].reason!, /Missing evidence.*order/);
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

test('a winning full candidate tests every changed rule privately and attributes only proved effects', async (t) => {
  const { runtime, run, runs, batches, worker, base } = fixture(t);
  runtime.assess = async () => ({ verifiable: true, reason: 'Rank',
    scores: [{ criterion_id: 'order', score: runs.at(-1)!.includes('Verify') ? 1 : 0.8, evidence: 'result.txt' }] });
  const result = await run();
  assert.equal(result.result?.published, true);
  assert.equal(runs.length, 6);
  assert.equal(result.test_results.length, 2);
  assert.equal(worker.recipe_get(base.id).latest_version_id, result.recipe_version_id);
  const [proved, neutral] = batches.at(-1)!.body.items.map((row: any) => row.pattern);
  assert.equal(proved.outcome, 'accepted');
  assert.equal(neutral.outcome, 'observed');
  assert.equal(neutral.attribution[0].verdict, 'neutral');
  assert.deepEqual(proved.attribution, [{ rule_id: 'verify', verdict: 'helpful',
    when: 'ordered', do_not_apply_when: 'order is irrelevant', instruction: 'Verify position', score: 1, comparison_score: 0.8,
    comparison_version_id: proved.attribution[0].comparison_version_id }]);
  assert.notEqual(proved.attribution[0].comparison_version_id, result.recipe_version_id);
  assert.doesNotMatch(JSON.stringify(result), /rule_id|source_pattern_ids|rule_trials/);
});

test('the first rule can be removed and a reduced candidate can rescue a failed full one', async (t) => {
  const { runtime, run, worker, base, batches } = fixture(t);
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const out = await generate(...args) as { rules: object[] };
    out.rules.reverse();
    return out;
  };
  const result = await run();
  assert.equal(result.result?.published, true);
  assert.equal(worker.recipe_get(base.id).active_version_id, result.recipe_version_id);
  assert.equal(batches.at(-1)!.body.items[1].pattern.outcome, 'suspected_harmful');
});

test('unchanged rules skip trials and unproven observations cannot overwrite an addressed pattern', async (t) => {
  const { runtime, run, worker, base, runs, batches } = fixture(t);
  // A non-perfect incumbent leaves room to improve, so only the unchanged rule skips a trial.
  runtime.assess = async () => ({ verifiable: true, reason: 'Tie below the maximum',
    scores: [{ criterion_id: 'order', score: 0.9, evidence: 'result.txt' }] });
  worker.store.tx(() => {
    const version = worker.store.append(base, { ...content, instructions: 'Copy the list.\n\n- When ordered: Verify position (Do not apply when: order is irrelevant)' });
    worker.store.publishRecipeVersion(base.id, version.id);
  });
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const out = await generate(...args) as { patterns: { id: string }[]; rules: { source_pattern_ids: string[] }[] };
    out.patterns[0].id = 'exp_solved';
    out.rules[0].source_pattern_ids = ['exp_solved'];
    return out;
  };
  const result = await run();
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.equal(runs.length, 3);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].body.items.length, 1);
  assert.notEqual(batches[0].body.items[0].experience_id, 'exp_solved');
});

test('Memory rejection retains status and request ID without persisting the server message', async (t) => {
  const { run, transport } = fixture(t);
  transport.reply = () => Response.json({ message: 'rejected test-secret' }, {
    status: 401, headers: { 'x-request-id': 'req_401' },
  });
  const result = await run();
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'memory_request_failed');
  assert.equal(result.error?.upstream_status, 401);
  assert.deepEqual(result.error?.upstream_error, { request_id: 'req_401' });
  assert.doesNotMatch(JSON.stringify(result.error), /test-secret/);
});

test('misordered receipts prevent promotion and partial feedback', async (t) => {
  const { run, worker, base, batches, transport } = fixture(t);
  transport.reply = (_, receipts) => Response.json({ items: receipts.reverse() });
  const result = await run();
  assert.equal(result.error?.code, 'invalid_response');
  assert.equal(worker.recipe_get(base.id).active_version_id, base.active_version_id);
  assert.deepEqual(batches.map(({ body }) => body.validate_only), [true]);
});

test('a publication failure never commits experience feedback', async (t) => {
  const { run, worker, base, batches } = fixture(t);
  t.mock.method(Object.getPrototypeOf(worker.store), 'publishRecipeVersion', () => false);
  const result = await run();
  assert.equal(result.status, 'failed');
  assert.equal(worker.recipe_get(base.id).active_version_id, base.active_version_id);
  assert.deepEqual(batches.map(({ body }) => body.validate_only), [true]);
});

test('after activation a lost receipt retries the identical batch without another replay or activation', async (t) => {
  const { client, run, worker, runtime, runs, batches, transport } = fixture(t);
  transport.reply = (body, items) => body.validate_only ? Response.json({ items }) : new Response('{}', { status: 503 });
  const result = await run();
  assert.equal(result.status, 'failed');
  assert.equal(result.result?.published, true);
  assert.equal(result.result?.feedback_pending, true);
  const count = runs.length;
  delete transport.reply;
  t.mock.method(Object.getPrototypeOf(worker.store), 'publishRecipeVersion', () => assert.fail('double publish'));
  t.mock.method(WorkerClient.prototype as any, 'launchWorker', async (_owner: string, slot: string) => {
    worker.store.release(slot);
    await worker.run_pending({ runtime });
  });
  const retry = { recipe_id: result.recipe_id!, retry_key: 'lost-receipt' };
  const resumed = await client.recover(retry);
  assert.equal(resumed.execution_id, result.id);
  assert.equal(resumed.scheduled, true);
  assert.equal((await client.recover(retry)).scheduled, undefined);
  const done = worker.execution_get(result.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.result?.feedback_pending, undefined);
  assert.equal(runs.length, count);
  assert.equal(batches.length, 3);
  assert.deepEqual(batches[1], batches[2]);
});

test('conflicting final receipts remain explicit and cannot be retried as transport failures', async (t) => {
  const { client, run, worker, batches, transport } = fixture(t);
  transport.reply = (body, items) => body.validate_only ? Response.json({ items }) : new Response('{}', { status: 409 });
  const result = await run();
  assert.equal(result.error?.code, 'memory_conflict');
  assert.equal(result.result?.published, true);
  assert.equal(worker.recipe_get(result.recipe_id!).active_version_id, result.recipe_version_id);
  await assert.rejects(client.recover({ recipe_id: result.recipe_id!, retry_key: 'stale' }), { code: 'invalid_state' });
  assert.equal(batches.length, 2);
});

test('a task package failure rolls back activation before committing any feedback', async (t) => {
  const { run, worker, base, batches } = fixture(t);
  writeFileSync(join(worker.data_dir, 'task-packages'), 'not a directory');
  const result = await run();
  assert.equal(result.status, 'failed');
  assert.equal(worker.recipe_get(base.id).active_version_id, base.active_version_id);
  assert.deepEqual(batches.map(({ body }) => body.validate_only), [true]);
});

test('missing checkpoint after publication fails closed without regenerating or sending a different batch', async (t) => {
  const { client, run, worker, runtime, runs, batches, transport } = fixture(t);
  transport.reply = (body, items) => body.validate_only ? Response.json({ items }) : new Response('{}', { status: 503 });
  const result = await run();
  assert.equal(result.result?.feedback_pending, true);
  const count = runs.length;
  rmSync(join(worker.data_dir, 'executions', result.id, 'checkpoints-1.sqlite3'));
  t.mock.method(WorkerClient.prototype as any, 'launchWorker', async (_owner: string, slot: string) => {
    worker.store.release(slot);
    await worker.run_pending({ runtime });
  });
  await client.recover({ recipe_id: result.recipe_id!, retry_key: 'no-checkpoint' });
  assert.equal(worker.execution_get(result.id).error?.code, 'invalid_state');
  assert.equal(runs.length, count);
  assert.equal(batches.length, 2);
});

test('two trials prioritize single sources and leave untested and incomparable rules unverified', async (t) => {
  const { runtime, run, worker, runs, batches } = fixture(t);
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const out = await generate(...args) as { rules: { id: string; when: string; do_not_apply_when: string; instruction: string; source_pattern_ids: string[] }[] };
    out.rules[0].source_pattern_ids = ['exp_order', 'sort'];
    out.rules.push(
      { id: 'check', when: 'done', do_not_apply_when: 'incomplete', instruction: 'Review', source_pattern_ids: ['sort'] },
      { id: 'verify_names', when: 'ready', do_not_apply_when: 'drafting', instruction: 'Verify spelling', source_pattern_ids: ['sort'] },
    );
    return out;
  };
  runtime.analyze = async () => ({ recipe_name: content.name, sufficient_information: true,
    rubrics: { criteria: [
      { id: 'order', description: 'Preserve order', source: 'agent_inference' },
      { id: 'format', description: 'Format', source: 'agent_inference', required: false },
    ] } });
  runtime.assess = async () => {
    const [order, format] = [[0.9, 1], [0.8, 0.8], [0.8, null], [1, 0.8], [0.9, 1], [0.8, 0.8]][runs.length - 1];
    return { verifiable: true, reason: 'Rank', scores: [
      { criterion_id: 'order', score: order, evidence: 'result.txt' },
      { criterion_id: 'format', status: format === null ? 'unverified' : 'verified', score: format, evidence: 'result.txt' },
    ] };
  };
  const result = await run();
  assert.equal(result.result?.published, true);
  assert.equal(runs.length, 6);
  assert.ok(runs.slice(2, 4).every((text) => text.includes('Verify position') && text.includes('Verify spelling')));
  assert.equal(result.test_results.length, 2);
  assert.equal(worker.execution_get(result.id).rule_trials?.length, 2);
  const [first, second] = batches.at(-1)!.body.items.map((row: any) => row.pattern);
  assert.equal(first.outcome, 'observed');
  assert.equal(second.outcome, 'observed');
  assert.deepEqual(second.attribution.map((row: any) => row.verdict), Array(4).fill('inconclusive'));
});

test('failed objective checks cannot turn an unverified required score into a comparable baseline', async (t) => {
  const { client, request, worker, runtime, runs, batches } = fixture(t);
  const queued = await client.execution_create(request);
  worker.store.tx(() => {
    const execution = worker.execution_get(queued.id);
    execution.policy.test_task!.checks = [{ kind: 'text_contains', path: 'result.txt', value: 'Verify' }];
    worker.store.save(execution);
  });
  const assess = runtime.assess;
  runtime.assess = async (...args) => runs.length === 2 ? {
    verifiable: true, reason: 'Missing required evidence',
    scores: [{ criterion_id: 'order', status: 'unverified', score: null, evidence: 'Unknown' }],
  } : assess(...args);
  await worker.run_pending({ runtime });
  const result = await client.execution_get(queued.id);
  assert.equal(result.test_results[1].status, 'unverifiable');
  assert.equal(result.result?.learning_decision, 'keep');
  assert.equal(runs.length, 2);
  assert.equal(batches.length, 0);
});


test('confirmed JSON gates perfect assessments without revealing the reference', async (t) => {
  const { client, request, worker, runtime, runs, batches } = fixture(t);
  const path = join(worker.data_dir, 'confirmed.json');
  writeFileSync(path, '{"stale":["a","missed"],"amount":42}');
  const job = await client.execution_create({ ...request, evidence: { ...request.evidence,
    files: [{ path, role: 'artifact', verify_json_as: 'result.json' }] } });
  writeFileSync(path, '{}');
  runtime.execute = async (context, files, workspace) => {
    assert.equal(files.length, 0);
    assert.doesNotMatch(JSON.stringify(context), /missed|scripts_disabled/);
    assert.deepEqual(context.environment_constraints, ['strict_json']);
    const instructions = (context.recipe as typeof content).instructions;
    assert.equal(instructions.includes('write only the raw JSON value'), runs.length === 0);
    assert.equal(instructions.includes('separate file'), runs.length === 0);
    if (!runs.length) {
      assert.ok(instructions.indexOf('Final delivery check') > instructions.lastIndexOf('- When '));
      assert.ok(instructions.endsWith('or trailing text.'));
    }
    assert.doesNotMatch(instructions, /confirmed\.json/);
    const output = runs.length ? '{"amount":42, "stale":["a","missed"]}' : '{"stale":["a"],"amount":42}';
    runs.push(output);
    writeFileSync(join(workspace, 'result.json'), output);
    return {};
  };
  runtime.assess = async () => ({ verifiable: true, reason: 'Perfect', scores: [
    { criterion_id: 'order', score: 1, evidence: 'result.json' },
  ] });
  await worker.run_pending({runtime});
  const result = await client.execution_get(job.id);
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.deepEqual(result.test_results.map((r) => [r.status,r.checks[0].passed]), [['failed',false],['passed',true]]);
  assert.equal(result.result?.published, false);
  assert.equal(runs.length, 2);
  assert.doesNotMatch(JSON.stringify(result.test_results[0].checks), /missed/);
  assert.deepEqual(batches[0].body.items[0].pattern.environment_constraints, ['strict_json']);
});


for (const [filename, declared, input_text, completes] of [
  ['report.json', true, 'Calculate the amount', true],
  ['report.json', false, 'Save report.json', true],
  ['report.json', false, 'Save old-report.json', false],
  ['confirmed.json', true, 'Save report.json', false],
] as const)
  test(`rules may name only declared or requested files: ${filename}, ${declared}, ${input_text}`, async (t) => {
    const { client, request, worker, runtime } = fixture(t);
    const path = join(worker.data_dir, filename);
    writeFileSync(path, '{"amount":42}');
    const job = await client.execution_create({ ...request, evidence: { ...request.evidence, input_text,
      files: [{ path, role: 'artifact', ...(declared && { verify_json_as: 'report.json' }) }] } });
    runtime.extract_feedback = async ([{ locator }]) => ({ items: [{
      kind: 'requirement', rule: `Deliver ${filename} as raw JSON`,
      evidence_refs: [{ material_id: locator.split('/')[0], locator }],
    }] });
    runtime.execute = async (_context, _files, workspace) => {
      writeFileSync(join(workspace, 'report.json'), '{"amount":42}');
      return {};
    };
    runtime.assess = async () => ({ verifiable: true, reason: 'Correct', scores: [
      { criterion_id: 'order', score: 1, evidence: 'report.json' },
    ] });
    await worker.run_pending({ runtime });
    const result = await client.execution_get(job.id);
    if (completes) assert.equal(result.status, 'completed', JSON.stringify(result.error));
    else assert.equal(result.error?.code, 'invalid_model_output');
  });


test('only the current request and declarations allow file names', async (t) => {
  const { worker: { data_dir }, runtime } = fixture(t);
  const worker = new WorkerClient({ data_dir, auto_start: false, config: { model: { model: 'fixture' } } });
  t.after(() => worker.close());
  const report = join(data_dir, 'report.json');
  const attached = join(data_dir, 'task-input.txt');
  writeFileSync(report, '{}');
  writeFileSync(attached, Buffer.concat([Buffer.from([0xff]), Buffer.from(' report.json')]));
  const earlier = worker.material_create({ manifest: { files: [
    { path: report, role: 'artifact', verify_json_as: 'report.json' }] } });
  const current = worker.material_create({ manifest: { files: [{ path: attached, role: 'input' }] } });
  const create = (id: string, test_task: object) => worker.execution_create({ material_ids: [id],
    policy: { artifact_confirmed: true, confirmation_ref: 'names', test_task } } as never);
  const source = await create(earlier.id, { instruction: 'Write the answer', replay_current_case: true });
  const separate = await create(earlier.id, { instruction: 'Write the answer' });
  const execution = await create(current.id, { instruction: 'Write the answer', input_locators: [current.files[0].locator] });
  const engine = new Engine(worker, runtime, 'worker', 1, execution.id) as any;
  assert.equal(engine.learningLiterals(execution, source.id).foundIn(['Save report.json']), true);
  assert.equal(engine.learningLiterals(separate).foundIn(['Save report.json']), true);
  assert.equal(engine.learningLiterals(source).foundIn(['Save report.json']), false);
});


test('JSON reference comparison preserves precision, integer fields, unique keys and snapshots', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'confirmed-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  function file(name: string, text: string) {
    const path = join(root, name);
    writeFileSync(path, text);
    return { path, snapshot: path, locator: 'test/' + name, role: 'artifact', description: '',
      size: text.length, sha256: digest(Buffer.from(text)) };
  }
  const ref = { ...file('ref', '{"a":1,"b":9007199254740993,"c":1.20}'), verify_json_as: 'out' };
  const passed = (text: string) => jsonChecks([ref], [file('out', text)])[0].passed;
  assert.equal(jsonChecks([ref], [])[0].passed, false);
  for (const token of ['true', '1.0', '1e0', '1,"a":1']) {
    assert.equal(passed('{"a":' + token + ',"b":9007199254740993,"c":1.20}'), false);
  }
  assert.equal(passed('{"a":1,"b":9007199254740992,"c":1.20}'), false);
  assert.equal(passed('{"a":1,"b":9007199254740993,"c":12e-1}'), true);
  writeFileSync(ref.path, '{}');
  assert.throws(() => passed('{}'), /integrity/);
});

test('a provisional reduced winner that loses confirmation stays private and cannot verify patterns', async (t) => {
  const { run, runtime, runs, worker, base, batches } = fixture(t);
  const assess = runtime.assess;
  runtime.assess = async (...args) => runs.length < 5 ? assess(...args)
    : { verifiable: true, reason: 'Reversal', scores: [
      { criterion_id: 'order', score: runs.at(-1)!.includes('Verify') ? 0.8 : 1, evidence: 'result.txt' },
    ] };
  const result = await run();
  assert.equal(result.result?.learning_decision, 'keep');
  assert.equal(result.recipe_version_id, result.test_results[0].version_id);
  assert.equal(worker.recipe_get(base.id).latest_version_id, result.recipe_version_id);
  assert.equal(worker.recipe_get(base.id).active_version_id, base.active_version_id);
  assert.equal(result.test_results.length, 2);
  assert.equal(runs.length, 6);
  assert.deepEqual(batches.map(({ body }) => body.validate_only), [false]);
  assert.ok(batches[0].body.items.every(({ pattern }: any) => !pattern.published && pattern.outcome !== 'accepted'));
});

test('a first full winner skips confirmation', async (t) => {
  const { client, request, worker, runtime, runs } = fixture(t);
  const created = await client.execution_create({ evidence: request.evidence, idempotency_key: 'first' });
  runtime.assess = async () => ({ verifiable: true, reason: 'Perfect',
    scores: [{ criterion_id: 'order', score: 1, evidence: 'result.txt' }] });
  await worker.run_pending({ runtime });
  const result = await client.execution_get(created.id);
  assert.equal(result.result?.learning_decision, 'promote');
  assert.equal(runs.length, 3);
});

test('a first reduced winner confirms harm by beating the full version twice', async (t) => {
  const { client, request, worker, runtime, runs, batches } = fixture(t);
  const created = await client.execution_create({ evidence: request.evidence, idempotency_key: 'first' });
  await worker.run_pending({ runtime });
  const result = await client.execution_get(created.id);
  assert.equal(result.result?.learning_decision, 'promote');
  assert.equal(runs.length, 5);
  assert.deepEqual(runs.slice(3), [runs[2], runs[0]]);
  assert.equal(batches[0].body.items[1].pattern.outcome, 'harmful');
});

test('direct objective gain confirms harm and skips confirmation without a baseline', async (t) => {
  const { client, request, worker, runtime, runs, batches } = fixture(t);
  const created = await client.execution_create({ evidence: request.evidence, idempotency_key: 'first' });
  worker.store.tx(() => {
    const current = worker.execution_get(created.id);
    current.policy.test_task!.checks = [{ kind: 'text_equals', path: 'result.txt', value: 'ordered' }];
    worker.store.save(current);
  });
  const execute = runtime.execute;
  runtime.execute = async (...args) => {
    const reply = await execute(...args);
    writeFileSync(join(args[2], 'result.txt'), runs.at(-1)!.includes('Sort') ? 'sorted' : 'ordered');
    return reply;
  };
  await worker.run_pending({ runtime });
  const result = await client.execution_get(created.id);
  assert.equal(result.result?.learning_decision, 'promote');
  assert.equal(runs.length, 3);
  assert.equal(batches[0].body.items[1].pattern.outcome, 'harmful');
});

test('scope fields are separate, single-line, nonempty, private and part of rule identity', () => {
  const rule = { id: 'rule', when: 'ordered', instruction: 'Check order', source_pattern_ids: ['pattern'] };
  const proposal = { ...content, no_action: false, patterns: [{ id: 'pattern', kind: 'success_pattern',
    situation: 'Ordered', action: 'Keep order', root_cause: 'Sequence matters', evidence_locators: ['material_input'] }] };
  const parse = (fields: object) => parseProposal({ ...proposal, rules: [{ ...rule, ...fields }] }, [],
    [{ role: 'context', locator: 'material_input' } as any], true);
  for (const value of [undefined, '  ', 'x'.repeat(401), 'ORDERED', 'material_input'])
    assert.throws(() => parse({ do_not_apply_when: value }), { code: 'invalid_model_output' });
  assert.equal(parse({ do_not_apply_when: 'a\nb' }).rules[0].do_not_apply_when, 'a b');
  const before = parse({ do_not_apply_when: 'optional' });
  const lines = new Set(renderProposal(before).instructions.split('\n'));
  assert.equal(trialIndices(before, lines).length, 0);
  const after = parse({ do_not_apply_when: 'explicitly waived' });
  assert.equal(trialIndices(after, lines).length, 1);
  assert.deepEqual(renderProposal(after, [0]), {
    name: content.name, description: 'Follow the current task and host requirements.', instructions: discipline,
  });
});

test('copied base rules stay out of shared instructions and historical constraints stay in generation', async (t) => {
  const { runtime, worker, base, run, runs, batches } = fixture(t);
  const old = '- When ordered: Verify position (Do not apply when: stale exclusion)';
  runtime.assess = async () => ({ verifiable: true, reason: 'Comparable',
    scores: [{ criterion_id: 'order', score: 0.9, evidence: 'result.txt' }] });
  worker.store.tx(() => {
    const version = worker.store.append(base, { ...content, instructions: content.instructions + '\n\n' + old });
    worker.store.publishRecipeVersion(base.id, version.id);
  });
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const learning = args[0].experience_learning as any;
    assert.equal(learning.can_run_scripts, true);
    assert.deepEqual(learning.environment_constraints, []);
    assert.deepEqual(learning.recalled[0].pattern.environment_constraints, ['scripts_disabled']);
    assert.equal(learning.recalled[0].pattern.attribution[0].verdict, 'suspected_harmful');
    return { ...await generate(...args) as object, instructions: content.instructions + '\n\n' + old };
  };
  const result = await run();
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.doesNotMatch(runs[0], /stale exclusion|scripts_disabled/);
  assert.doesNotMatch(runs[2], /Verify position|stale exclusion|order is irrelevant/);
  assert.doesNotMatch(JSON.stringify(batches), /scripts_disabled/);
});

test('a tie on confirmation cannot verify a full winner or demote an addressed pattern', async (t) => {
  const { run, runtime, runs, batches, worker, base } = fixture(t);
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const out = await generate(...args) as { patterns: { id: string }[]; rules: { source_pattern_ids: string[] }[] };
    out.patterns[1].id = 'exp_solved';
    out.rules[1].source_pattern_ids = ['exp_solved'];
    return out;
  };
  runtime.assess = async () => ({ verifiable: true, reason: 'Compared',
    scores: [{ criterion_id: 'order', score: [0.9, 0.8, 0.7, 1, 0.8, 0.8][runs.length - 1], evidence: 'result.txt' }] });
  const result = await run();
  assert.equal(result.result?.learning_decision, 'keep');
  assert.equal(worker.recipe_get(base.id).active_version_id, base.active_version_id);
  assert.equal(runs.length, 6);
  assert.equal(batches.length, 1);
  const items = batches[0].body.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].experience_id, 'exp_order');
  assert.equal(items[0].pattern.outcome, 'observed');
});

test('compiles even paraphrased instructions and descriptions exclusively from surviving rules', async (t) => {
  const { runtime, run, worker } = fixture(t);
  const generate = runtime.generate;
  runtime.generate = async (...args) => ({
    ...await generate(...args) as object, description: 'Always reorder records', instructions: 'Reorder all records.',
  });
  const execute = runtime.execute;
  const recipes: typeof content[] = [];
  runtime.execute = async (...args) => {
    recipes.push(args[0].recipe as typeof content);
    return execute(...args);
  };
  const result = await run();
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.deepEqual(recipes.map((r) => r.description), [
    'ordered; unsorted', content.description, 'unsorted', 'ordered', 'ordered', content.description,
  ]);
  assert.doesNotMatch(JSON.stringify([recipes, worker.execution_get(result.id).learning_draft]), /reorder/i);
  const winner = worker.store.version(result.recipe_id!, result.recipe_version_id!).content;
  assert.deepEqual(winner, { name: content.name, description: 'ordered',
    instructions: discipline + '\n\n- When ordered: Verify position (Do not apply when: order is irrelevant)' });
});

const earlierRule = { rule_id: 'r', when: 'pending', do_not_apply_when: 'settled', instruction: 'Inspect the sequence',
  verdict: 'neutral', score: 0.75, comparison_score: 0.75 };
const earlierEvent = { revision: 2, outcome: 'observed', published: false, attribution: [earlierRule] };

test('the generation model sees bounded prior verdicts and publication independently, without source or version IDs', async (t) => {
  const { runtime, run } = fixture(t, { outcome: 'observed', published: false, history: [
    { ...earlierEvent, source_ref: 'private-origin', attribution: [{ ...earlierRule, comparison_version_id: 'private-version' }] },
    { revision: 1, outcome: 'accepted', attribution: [{ ...earlierRule, verdict: 'helpful' }] },
  ] });
  const generate = runtime.generate;
  let pattern: any;
  runtime.generate = async (...args) => {
    pattern = (args[0].experience_learning as any).recalled[0].pattern;
    return generate(...args);
  };
  const execute = runtime.execute;
  runtime.execute = async (...args) => {
    assert.doesNotMatch(JSON.stringify(args[0]), /pending|private-origin|private-version|prior|history|Inspect the sequence/);
    return execute(...args);
  };
  const result = await run();
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.equal(pattern.outcome, 'observed');
  assert.equal(pattern.published, false);
  assert.deepEqual(pattern.history, [earlierEvent,
    { revision: 1, outcome: 'accepted', attribution: [{ ...earlierRule, verdict: 'helpful' }] }]);
});

for (const [label, history] of Object.entries({
  overflow: Array(9).fill(earlierEvent),
  current: [{ ...earlierEvent, revision: 3 }],
  unordered: [{ ...earlierEvent, revision: 1 }, earlierEvent],
  invalid: [{ ...earlierEvent, published: 'false' }],
})) test('rejects ' + label + ' history before generation', async (t) => {
  const { run, runs } = fixture(t, { history });
  assert.equal((await run()).error?.code, 'invalid_response');
  assert.deepEqual(runs, []);
});

function addSuccessRules(runtime: Runtime) {
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const out = await generate(...args) as { patterns: any[]; rules: any[] };
    out.patterns[1].kind = 'success_pattern';
    for (const id of ['audit', 'compare'])
      out.rules.push({ ...out.rules[1], id, instruction: id, when: 'requires ' + id });
    return out;
  };
}

test('diagnosing a regression tries the named subset first and never credits group removal to one rule', async (t) => {
  const { runtime, run, worker, runs, batches } = fixture(t);
  addSuccessRules(runtime);
  const execute = runtime.execute;
  runtime.execute = async (...args) => {
    writeFileSync(args[3], JSON.stringify({ messages: [
      { role: 'assistant', tool_calls: [{ function: { name: runs.length === 1 ? 'read_evidence' : 'write_output',
        arguments: '{"content":"private-arguments"}' } }] },
      { role: 'tool', content: 'private-output' },
    ] }));
    return execute(...args);
  };
  const observed: any[] = [];
  runtime.diagnose = async (context) => {
    observed.push(context);
    return { drop_rule_ids: ['audit', 'change'], reason: 'private-diagnosis' };
  };
  const result = await run();
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.equal(observed.length, 1);
  assert.deepEqual(observed[0].incumbent.actions, ['read_evidence']);
  assert.deepEqual(observed[0].candidate.actions, ['write_output']);
  assert.equal(observed[0].incumbent.score, 0.8);
  assert.equal(observed[0].candidate.score, 0.3);
  assert.doesNotMatch(JSON.stringify(observed), /private-|exp_order|source_pattern_ids|evidence_locators|workspace/);
  assert.equal(runs.length, 5);
  assert.match(runs[2], /compare/);
  assert.match(runs[2], /Verify position/);
  assert.doesNotMatch(runs[2], /audit|Sort/);
  assert.deepEqual(runs.slice(3), [runs[2], runs[1]]);
  assert.equal(result.result?.published, true);
  const version = worker.store.version<typeof content>(result.recipe_id!, result.recipe_version_id!);
  assert.equal(version.content.instructions, runs[2]);
  assert.equal(version.content.description, 'ordered; requires compare');
  assert.doesNotMatch(JSON.stringify([result, batches, worker.execution_get(result.id)]), /private-diagnosis/);
  assert.equal(batches.length, 2);
  for (const { pattern } of batches[0].body.items) {
    assert.equal(pattern.outcome, 'observed');
    for (const row of pattern.attribution) {
      assert.equal(row.verdict, 'inconclusive');
      assert.equal(row.comparison_score, null);
      assert.equal(row.comparison_version_id, undefined);
    }
  }
});

test('regression trials deduplicate the failure core, stop at four and leave the incumbent active', async (t) => {
  const { runtime, run, worker, base, runs } = fixture(t);
  addSuccessRules(runtime);
  runtime.diagnose = async () => ({ drop_rule_ids: ['change', 'audit', 'compare'], reason: 'Test the core' });
  runtime.assess = async () => ({ verifiable: true, reason: 'Rank',
    scores: [{ criterion_id: 'order', score: runs.length === 2 ? 0.9 : 0.7, evidence: 'result.txt' }] });
  const result = await run();
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.equal(result.result?.published, false);
  assert.equal(worker.recipe_get(base.id).active_version_id, base.active_version_id);
  assert.equal(runs.length, 6);
  assert.equal(new Set(runs).size, runs.length);
  assert.match(runs[2], /Verify position/);
  assert.doesNotMatch(runs[2], /Sort|audit|compare/);
  assert.doesNotMatch(runs[3], /Verify position/);
  assert.doesNotMatch(runs[4], /Sort/);
  assert.doesNotMatch(runs[5], /audit/);
});

test('a failed first version tries only the failure core first, with no diagnosis or group attribution', async (t) => {
  const { client, request, worker, runtime, runs, batches } = fixture(t);
  addSuccessRules(runtime);
  runtime.diagnose = async () => assert.fail('no incumbent');
  const created = await client.execution_create({ evidence: request.evidence, idempotency_key: 'first' });
  await worker.run_pending({ runtime });
  const result = await client.execution_get(created.id);
  assert.equal(result.result?.published, true);
  assert.equal(runs.length, 4);
  assert.doesNotMatch(runs[1], /Sort|audit|compare/);
  assert.deepEqual(runs.slice(2), [runs[1], runs[0]]);
  assert.equal(batches[0].body.items[1].pattern.outcome, 'observed');
});

for (const ids of [['unknown'], ['change', 'change']]) test('diagnosis rejects invalid rule IDs ' + ids, async (t) => {
  const { runtime, run, runs, batches } = fixture(t);
  runtime.diagnose = async () => ({ drop_rule_ids: ids, reason: 'Conflicting rule' });
  assert.equal((await run()).error?.code, 'invalid_model_output');
  assert.equal(runs.length, 2);
  assert.equal(batches.length, 0);
});

test('failed versions with no regression test grouped removals without attributing blame', async () => {
  const proposal = parseProposal({ ...content, no_action: false, patterns: [
    { id: 'p', kind: 'failure_pattern', situation: 'Task', action: 'Check', root_cause: 'Skipped', evidence_locators: ['input'] },
  ], rules: [0, 1, 2, 3].map((i) => ({ id: 'r' + i, when: 'case ' + i, do_not_apply_when: 'done',
    instruction: 'Verify ' + i, source_pattern_ids: ['p'] })) }, [], [{ role: 'context', locator: 'input' } as any], true);
  const base = { status: 'failed', score: 0.6, checks: [],
    scores: [{ criterion_id: 'a', score: 0.6, evidence: 'check' }] } as unknown as TestResult;
  assert.deepEqual(await planRemovals(proposal, new Set(), base, base, async () => assert.fail('tie')),
    [[0], [1], [0, 1], [2, 3]]);
  const unverified = { ...base, scores: [{ ...base.scores[0], score: null }] };
  assert.deepEqual(await planRemovals(proposal, new Set(), unverified, base,
    async () => ({ drop_rule_ids: ['r3', 'r1'], reason: 'Missing evidence' })), [[1, 3], [0], [1], [2]]);
});

test('recovery after a private trial interruption reuses the diagnosis and completed comparisons', async (t) => {
  const { worker, client, request, runtime, runs } = fixture(t);
  const job = await client.execution_create(request);
  const claim = worker.store.claim('first-worker', 30, 2)!;
  const interrupted = new Engine(worker, {
    ...runtime,
    diagnose: async () => ({ drop_rule_ids: ['change'], reason: 'Unwanted reordering.' }),
    execute: async (...args) => {
      if (runs.length === 2) throw new Error('trial interrupted');
      return runtime.execute(...args);
    },
  }, 'first-worker', claim.fence, job.id);
  await assert.rejects(interrupted.run(), /trial interrupted/);
  worker.store.db.prepare('UPDATE executions SET lease_until = 0 WHERE id = ?').run(job.id);
  await worker.run_pending({ runtime: { ...runtime, diagnose: async () => assert.fail('repeated diagnosis') } });
  const result = await client.execution_get(job.id);
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.equal(result.result?.published, true);
  assert.equal(runs.length, 5);
  assert.doesNotMatch(runs[2], /Sort/);
  assert.deepEqual(runs.slice(3), [runs[2], runs[1]]);
});

test('removing the only rule is diagnostic and never releases an empty recipe', async (t) => {
  const { client, request, worker, runtime } = fixture(t);
  const created = await client.execution_create({ evidence: request.evidence, idempotency_key: 'first' });
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const data = await generate(...args) as any;
    data.rules = data.rules.slice(1);
    return data;
  };
  await worker.run_pending({ runtime });
  const result = await client.execution_get(created.id);
  assert.equal(result.result?.learning_decision, 'keep');
  assert.equal(result.test_results.length, 1);
});

test('a fresh local label for an exact unique recurrence keeps the prior revision and rule link', async (t) => {
  const { runtime, run, batches } = fixture(t, { root_cause: 'Earlier rounding' });
  const generate = runtime.generate;
  runtime.generate = async (...args) => {
    const data = await generate(...args) as any;
    data.patterns[0] = { ...data.patterns[0], id: 'local-name', situation: 'Ordered input',
      action: 'Use stable ordering', root_cause: 'Earlier rounding' };
    data.rules[0].source_pattern_ids = ['local-name'];
    return data;
  };
  const result = await run();
  assert.equal(result.status, 'completed');
  const event = batches.at(-1)!.body.items[0];
  assert.equal(event.experience_id, 'exp_order');
  assert.equal(event.pattern.expected_revision, 3);
  assert.equal(event.pattern.attribution[0].rule_id, 'verify');
});

test('the evaluator of a current-case replay is given the recorded delivery and the feedback', () => {
  const file = (role: string, description: string) => ({
    path: role, snapshot: role, locator: 'material_x/' + role, role, description, size: 0, sha256: '',
  });
  const labelled = caseOutcomeFiles([
    file('context', ''), file('input', ''), file('artifact', ''),
    file('reference', ''), file('feedback', 'From finance'),
  ]);
  assert.deepEqual(labelled.map((entry) => [entry.role, entry.description]), [
    ['artifact', 'Delivery recorded for this case'],
    ['feedback', 'User feedback on this case. From finance'],
  ]);
});
