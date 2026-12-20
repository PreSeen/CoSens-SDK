import { proposalFields } from './experience-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RSIClient as WorkerClient } from '../src/rsi/client.js';
import { RSIClient } from '../src/rsi/index.js';
import type { Execution, Question, Runtime } from '../src/rsi/models.js';
import { Store } from '../src/rsi/store.js';
import { seedRecipe } from './recipe-fixtures.js';

const question = (id: string, revision: number): Question => ({
  id,
  revision,
  question: `Choose for ${id}`,
  options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
  assumption: 'Assume A',
});

test('local execution inputs reject cloud-only evidence creation timestamps', async (t) => {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-local-evidence-'));
  const client = new RSIClient({
    data_dir, model_id: 'fixture', base_url: 'http://127.0.0.1:1/v1', api_key: 'fixture',
    config: { auto_start: false },
  });
  t.after(() => {
    client.close();
    rmSync(data_dir, { recursive: true, force: true });
  });
  const context_path = join(data_dir, 'context.md');
  writeFileSync(context_path, 'Synthetic context');
  const evidence = { context_path, files: [], created_at: '2026-11-29T00:00:00Z' };
  const expectCloudOnlyRejection = (error: unknown): boolean =>
    error instanceof Error && error.message.includes('created_at');

  await assert.rejects(
    () => client.execution_create({ idempotency_key: 'create', evidence }),
    expectCloudOnlyRejection,
  );
  await assert.rejects(
    () => client.execution_append_evidence('fixture', evidence),
    expectCloudOnlyRejection,
  );
  await assert.rejects(
    () => client.task_restart('fixture', { idempotency_key: 'restart', evidence }),
    expectCloudOnlyRejection,
  );
});

test('Task restart follows legacy clarification and preserves the prior attempts', async (t) => {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-task-'));
  const client = new RSIClient({
    data_dir, model_id: 'fixture', base_url: 'http://127.0.0.1:1/v1', api_key: 'fixture',
    config: { auto_start: false },
  });
  const store = new Store(data_dir);
  t.after(() => {
    store.close();
    client.close();
    rmSync(data_dir, { recursive: true, force: true });
  });
  const context_path = join(data_dir, 'context.md');
  const path = join(data_dir, 'RECIPE.md');
  const originalInput = join(data_dir, 'original-input.csv');
  const newInput = join(data_dir, 'new-input.csv');
  writeFileSync(context_path, 'A task');
  writeFileSync(path, '---\nname: Sample\ndescription: Test Recipe\n---\nMake the report.\n');
  writeFileSync(originalInput, 'col\noriginal\n');
  writeFileSync(newInput, 'col\nexample\n');
  const recipe = await seedRecipe(data_dir, path);
  const recipe_reference = { path, recipe_id: recipe.id };
  const first = await client.execution_create({
    evidence: { context_path, files: [{ path: originalInput, role: 'input' }] },
    idempotency_key: 'initial', recipe_reference,
  });
  const initial = await client.task_get(first.id);
  assert.equal(initial.task_id, first.id);
  assert.equal(initial.recipe_id, recipe.id);
  assert.equal(initial.recipe_version_id, null);
  assert.equal(initial.recipe_zip_path, null);
  const second = await client.execution_create({
    evidence: { context_path, files: [] }, idempotency_key: 'separate-update', recipe_reference,
  });
  const stale = question('stale', 1);
  store.save({ ...store.get<Execution>(second.id, 'execution'), questions: [stale] });
  await client.execution_append_evidence(second.id, {
    context_path, files: [{ path: newInput, role: 'reference' }],
  });
  await assert.rejects(client.execution_clarification_answer(second.id, {
    question_id: stale.id, question_revision: stale.revision, answer: ['a'],
  }), /missing or stale/);
  assert.equal((await client.task_get(second.id)).pending_question_count, 0);
  const firstQuestion = question('first', 1);
  store.save({ ...store.get<Execution>(first.id, 'execution'), status: 'running', questions: [firstQuestion] });
  const running = await client.task_get(first.id);
  assert.equal(running.recipe_id, recipe.id);
  assert.equal(running.recipe_version_id, null);
  assert.equal(running.recipe_zip_path, null);
  const reply = await client.execution_clarification_answer(first.id, {
    question_id: firstQuestion.id, question_revision: firstQuestion.revision, answer: ['a'],
  });
  assert.ok(reply.continuation_execution_id);
  const legacyId = reply.continuation_execution_id;
  store.save({ ...store.get<Execution>(first.id, 'execution'), continuation_execution_id: undefined, questions: [] });
  const legacy = store.get<Execution>(legacyId, 'execution');
  const secondQuestion = question('second', legacy.input_revision);
  const error = { code: 'timeout', type: 'fixture', stage: 'analyze' };
  store.save({ ...legacy, status: 'failed', questions: [secondQuestion], error });

  const failed = await client.task_get(first.id);
  assert.deepEqual(failed.execution_ids, [first.id, legacyId]);
  assert.deepEqual(failed.pending_questions, []);
  assert.deepEqual(failed.clarification_history.map((entry) => [entry.question_id, entry.answer?.selected_option_ids]), [
    ['first', ['a']], ['second', undefined],
  ]);
  assert.deepEqual(failed.error, error);
  assert.equal(failed.artifact, null);
  assert.deepEqual(new Set((await client.task_list()).map(({ task_id }) => task_id)), new Set([second.id, first.id]));

  await assert.rejects(client.task_restart(first.id, {
    idempotency_key: 'invalid-restart',
    evidence: { context_path, files: [{ path: originalInput, role: 'feedback' }] },
  }), /cannot also have a learning-only role/);
  assert.deepEqual((await client.task_get(first.id)).execution_ids, [first.id, legacyId]);

  const options = { idempotency_key: 'restart', evidence: { context_path, files: [{ path: newInput, role: 'input' as const }] } };
  const restarted = await client.task_restart(first.id, options);
  assert.notEqual(restarted.execution_id, legacyId);
  assert.deepEqual(await client.task_restart(first.id, options), restarted);
  assert.deepEqual(store.get<Execution>(legacyId, 'execution').error, error);
  const queued = store.get<Execution>(restarted.execution_id, 'execution');
  assert.equal(queued.recipe_id, recipe.id);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.recipe_version_id, null);
  assert.equal(queued.material_ids.length, 2);
  assert.equal(queued.policy.test_task?.input_locators?.length, 2);
  assert.ok(queued.answers['first:1']);
  assert.deepEqual(queued.questions, []);

  store.save({ ...queued, status: 'running' });
  const runningAgain = await client.task_restart(first.id, { idempotency_key: 'restart-again' });
  assert.equal(store.get<Execution>(queued.id, 'execution').status, 'cancelled');
  const detail = await client.task_get(first.id);
  assert.deepEqual(detail.execution_ids, [first.id, legacyId, queued.id, runningAgain.execution_id]);
  assert.equal(detail.execution_id, runningAgain.execution_id);
  assert.equal((await client.task_restart(first.id, options)).execution_id, queued.id);
  assert.equal((await client.task_get(second.id)).execution_id, second.id);
});

test('append stores the context only when it changes and analysis reads the latest context', async (t) => {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-append-context-'));
  const client = new RSIClient({
    data_dir, model_id: 'fixture', base_url: 'http://127.0.0.1:1/v1', api_key: 'fixture',
    config: { auto_start: false },
  });
  const worker = new WorkerClient({ data_dir, auto_start: false });
  t.after(() => {
    client.close();
    worker.close();
    rmSync(data_dir, { recursive: true, force: true });
  });
  const context_path = join(data_dir, 'context.md');
  const input = join(data_dir, 'input.txt');
  const feedback = join(data_dir, 'feedback.md');
  const more = join(data_dir, 'more.md');
  writeFileSync(context_path, 'User: write the answer to answer.txt');
  writeFileSync(input, '42');
  writeFileSync(feedback, 'User: keep the answer on one line');
  writeFileSync(more, 'User: also add a trailing newline');
  const created = await client.execution_create({
    evidence: { context_path, files: [{ path: input, role: 'input' }] },
    idempotency_key: 'delivery',
  });
  const roles = (execution: { evidence: { role: string }[] }) => execution.evidence.map(({ role }) => role);

  const same = { context_path, files: [{ path: feedback, role: 'feedback' as const }] };
  const updated = await client.execution_append_evidence(created.id, same);
  assert.deepEqual(roles(updated), ['context', 'input', 'feedback']);
  const materialId = updated.evidence.at(-1)!.locator.split('/')[0];
  assert.deepEqual(readdirSync(join(data_dir, 'materials', materialId)), ['1.md']);
  assert.deepEqual(await client.execution_append_evidence(created.id, same), updated);
  assert.deepEqual(await client.execution_append_evidence(created.id, { context_path, files: [] }), updated);
  assert.deepEqual(
    await client.execution_append_evidence(created.id, { files: [{ path: feedback, role: 'feedback' }] }),
    updated,
  );
  await assert.rejects(
    () => client.execution_append_evidence(created.id, { files: [] }),
    /context_path or files/,
  );

  const withoutContext = await client.execution_append_evidence(created.id, {
    files: [{ path: more, role: 'feedback' }],
  });
  assert.deepEqual(roles(withoutContext), ['context', 'input', 'feedback', 'feedback']);
  writeFileSync(context_path, 'User: write the answer to answer.txt\nUser: keep it on one line');
  const changed = await client.execution_append_evidence(created.id, { context_path, files: [] });
  assert.deepEqual(roles(changed), ['context', 'input', 'feedback', 'feedback', 'context']);
  assert.equal(changed.input_revision, 4);

  let analyzed: { role: string; sha256: string }[] = [];
  const runtime: Runtime = {
    async analyze(_context, files) {
      analyzed = files;
      return {
        recipe_name: 'Write the answer',
        sufficient_information: true,
        rubrics: { criteria: [{ id: 'answer', description: 'Write the answer', source: 'agent_inference' }] },
      };
    },
    async generate(_context, files) {
      return { ...proposalFields(files), name: 'Write the answer', description: 'Write the answer.', instructions: 'Write 42 to answer.txt.' };
    },
    async execute(_context, _files, workspace) {
      writeFileSync(join(workspace, 'answer.txt'), '42');
      return {};
    },
    async assess() {
      return { verifiable: true, scores: [{ criterion_id: 'answer', score: 1, evidence: 'answer.txt' }], reason: 'Done.' };
    },
  };
  await worker.run_pending({ runtime });
  assert.deepEqual(analyzed.map(({ role }) => role), ['input', 'feedback', 'feedback', 'context']);
  assert.equal(analyzed.at(-1)!.sha256, changed.evidence.at(-1)!.sha256);
});

test('restart with an unchanged context attaches no material', async (t) => {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-restart-context-'));
  const client = new RSIClient({
    data_dir, model_id: 'fixture', base_url: 'http://127.0.0.1:1/v1', api_key: 'fixture',
    config: { auto_start: false },
  });
  t.after(() => {
    client.close();
    rmSync(data_dir, { recursive: true, force: true });
  });
  const context_path = join(data_dir, 'context.md');
  writeFileSync(context_path, 'initial context');
  const evidence = { context_path, files: [] };
  const root = await client.execution_create({ evidence, idempotency_key: 'first' });
  const restarted = await client.task_restart(root.id, { idempotency_key: 'restart', evidence });
  assert.deepEqual((await client.execution_get(restarted.execution_id)).evidence, root.evidence);
  assert.equal(readdirSync(join(data_dir, 'materials')).length, 1);
});
