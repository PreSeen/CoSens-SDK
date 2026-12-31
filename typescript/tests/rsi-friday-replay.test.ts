import { memoryResponse, proposalFields } from './experience-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RSIClient as WorkerClient } from '../src/rsi/client.js';
import { RSIClient } from '../src/rsi/index.js';
import { bindModelHeaders } from '../src/rsi/model-headers.js';
import { replayTurns, replayUserRequest } from '../src/rsi/replay-context.js';
import type { Execution, Runtime } from '../src/rsi/models.js';

const original = '保持顺序并保存到 todo.md：\n确认销售额\n核对退款金额';
const prior = '保持顺序并保存到 prior.md：\n查询历史订单\n核对历史发票';
const changed = '保持顺序并保存到 changed.md：\n修改磁盘输入\n忽略原始请求';
const explicit = '保持顺序并保存到 explicit.md：\n检查库存\n核对发货数量';

function user(text: string, metadata = { 'friday.client': 'desktop' }) {
  return { id: 'source-user', type: 'user', metadata, time: { created: 3 }, text, files: [] };
}

function assistant(id: string, text: string) {
  return { id, type: 'assistant', finish: 'stop', time: { completed: 5 }, content: [{ type: 'text', text }] };
}

function fridayContext(current: ReturnType<typeof user>) {
  return JSON.stringify({
    version: 1,
    messages: [
      { ...user(prior), id: 'earlier-user' },
      assistant('earlier-reply', 'Older assistant reply.'),
      { id: 'idle', type: 'idle', outcome: 'succeeded' },
      current,
      assistant('source-reply', 'Historical assistant answer.'),
    ],
    feedback: 'Historical feedback.',
  });
}

function fixture(t: TestContext, model_id = 'fixture') {
  const directory = mkdtempSync(join(tmpdir(), 'rsi-friday-replay-'));
  const client = new RSIClient({
    data_dir: directory,
    model_id,
    base_url: 'http://127.0.0.1:1/v1',
    api_key: 'fixture',
    config: { auto_start: false },
  });
  const worker = new WorkerClient({ data_dir: directory, auto_start: false });
  t.after(() => {
    client.close();
    worker.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const context_path = join(directory, 'context.json');
  const artifact = join(directory, 'historical-output.md');
  writeFileSync(artifact, 'Historical file content.');
  const evidence = { context_path, files: [{ path: artifact, role: 'artifact' as const }] };
  const replays: { instruction: string; roles: string[] }[] = [];
  const runtime: Runtime = {
    async analyze() {
      return {
        recipe_name: 'Organize a checklist',
        sufficient_information: true,
        rubrics: { criteria: [{ id: 'order', description: 'Preserve list order', source: 'agent_inference' }] },
      };
    },
    async generate(_context, files) {
      return {
        ...proposalFields(files),
        name: 'Organize a checklist',
        description: 'Write a checklist in the requested order.',
        instructions: 'Use the supplied request to determine the list and destination.',
      };
    },
    async execute(context, files, workspace) {
      const { instruction } = context.test_task as { instruction: string };
      replays.push({ instruction, roles: files.map(({ role }) => role) });
      const firstInput = files.find(({ role }) => role === 'input');
      const request = firstInput ? readFileSync(firstInput.snapshot, 'utf8') : instruction;
      const details = /保存到 ([\w-]+\.md)：\n([^\n]+)\n([^\n]+)/u.exec(request);
      if (details) {
        const [, path, first, second] = details;
        writeFileSync(join(workspace, path), `- [ ] ${first}\n- [ ] ${second}\n`);
      }
      return {};
    },
    async assess(context, files) {
      const { instruction } = context.test_task as { instruction: string };
      assert.equal(instruction, replays.at(-1)?.instruction);
      assert.ok(files.every(({ role }) => role === 'artifact' || role === 'input'));
      const artifact = files.find(({ role }) => role === 'artifact');
      assert.ok(artifact);
      return {
        verifiable: true,
        scores: [{ criterion_id: 'order', score: 1, evidence: artifact.locator }],
        reason: 'The replay produced the checklist.',
      };
    },
  };

  return { client, worker, evidence, replays, run: () => worker.run_pending({ runtime }) };
}

test('Friday replay gives the executor the anchored frozen request for new tasks and legacy retries', async (t) => {
  const { client, worker, evidence, replays, run } = fixture(t);
  writeFileSync(evidence.context_path, fridayContext(user(original)));
  const request = { evidence, idempotency_key: 'friday-authoring:new' };
  const execution = await client.execution_create(request);
  const legacy = await client.execution_create({ evidence, idempotency_key: 'friday-authoring:legacy' });
  writeFileSync(evidence.context_path, fridayContext(user(changed)));
  await client.execution_append_evidence(legacy.id, { context_path: evidence.context_path, files: [] });
  worker.store.save({ ...worker.store.get<Execution>(legacy.id, 'execution'), status: 'failed', stage: 'failed' });

  assert.equal((await client.execution_create(request)).id, execution.id);
  const retryOptions = { idempotency_key: 'friday-authoring-retry:legacy' };
  const retry = await client.task_restart(legacy.id, retryOptions);
  assert.notEqual(retry.execution_id, legacy.id);
  assert.equal((await client.task_restart(legacy.id, retryOptions)).execution_id, retry.execution_id);
  assert.equal((await client.execution_get(legacy.id)).status, 'failed');
  assert.deepEqual(await run(), { processed: 2 });

  assert.equal(replays.length, 4);
  for (const { instruction, roles } of replays) {
    assert.deepEqual(roles, []);
    assert.ok(instruction.includes(original));
    for (const excluded of [prior, changed, 'Historical assistant answer.', 'Historical feedback.', 'Historical file content.']) {
      assert.ok(!instruction.includes(excluded));
    }
  }
  for (const id of [execution.id, retry.execution_id]) {
    const result = await client.execution_get(id);
    assert.equal(result.status, 'completed', JSON.stringify(result.error));
    const [replayed] = result.test_results;
    assert.equal(replayed.status, 'passed');
    assert.deepEqual(replayed.artifacts.map(({ locator }) => locator), ['test/todo.md']);
    assert.equal(readFileSync(replayed.artifacts[0].path, 'utf8'), '- [ ] 确认销售额\n- [ ] 核对退款金额\n');
  }
});

test('Friday replay respects the original entry point, authoring commands, and explicit input', async (t) => {
  const { client, evidence, replays, run } = fixture(t);
  writeFileSync(evidence.context_path, fridayContext(user(original)));
  // The context shape alone does not authorize use of the supplied message.
  const unrelated = await client.execution_create({ evidence, idempotency_key: 'other:friday-authoring:fixture' });
  writeFileSync(evidence.context_path, fridayContext(user(command, marked)));
  const withText = await client.execution_create({
    evidence: { ...evidence, input_text: explicit }, idempotency_key: 'friday-authoring:explicit',
  });
  writeFileSync(evidence.context_path, fridayContext(user(`/rsi ${original}`, marked)));
  const mixed = await client.execution_create({ evidence, idempotency_key: 'friday-authoring:command' });
  assert.deepEqual(await run(), { processed: 3 });

  assert.ok(replays.every(({ instruction }) => !instruction.includes(prior)));
  assert.ok(replays.filter(({ roles }) => roles.length).every(({ instruction }) =>
    !instruction.includes('Original user request')));
  assert.equal((await client.execution_get(unrelated.id)).test_results[0].status, 'unverifiable');
  const [fromCommand] = (await client.execution_get(mixed.id)).test_results;
  assert.equal(fromCommand.status, 'passed');
  assert.deepEqual(fromCommand.artifacts.map(({ locator }) => locator), ['test/todo.md']);
  const [replayed] = (await client.execution_get(withText.id)).test_results;
  assert.equal(replayed.status, 'passed');
  assert.deepEqual(replayed.artifacts.map(({ locator }) => locator), ['test/explicit.md']);
});

const command = '帮我生成Recipe吧';
const marked = { 'friday.client': 'desktop', 'friday.intent': 'recipe-authoring' };
const renewal = '请完成客户续约风险评审，按客户编号列出所有近30天未登录的高风险客户，将名单写入 risk.md。\n\n' +
  '客户编号,合同金额,续约日期,未登录天数,未结工单数\n' +
  Array.from({ length: 47 }, (_, i) => `C${String(i + 1).padStart(3, '0')},120000,2026-12-25,${10 + i},04\n`).join('');

for (const tagged of [false, true]) {
  test(`Friday text-only renewal replay reaches both model traces and publication (marked=${tagged})`, async (t) => {
    const { client, worker, evidence: { context_path } } = fixture(t);
    const binding = bindModelHeaders('http://127.0.0.1:1/v1', 'fixture', { Authorization: 'Bearer fixture' });
    const previous = process.env[binding.name];
    process.env[binding.name] = binding.value;
    t.after(() => {
      if (previous === undefined) delete process.env[binding.name];
      else process.env[binding.name] = previous;
    });
    assert.equal(renewal.length, 1441);
    const expected = Array.from({ length: 27 }, (_, i) => `C0${21 + i}`).join('\n');
    writeFileSync(context_path, JSON.stringify({
      version: 1, feedback: '',
      messages: [
        user(renewal), assistant('business', 'Historical analysis, never a replay input.'),
        { type: 'idle', outcome: 'succeeded' },
        { ...user(command, tagged ? marked : undefined), id: 'create' }, assistant('confirmed', 'Confirmed.'),
      ],
    }));

    // Only the external transports are simulated. Let the real runtime read the request,
    // write the deliverable, persist both traces and apply the publication rules.
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const memory = memoryResponse(url, options);
      if (memory) return memory;
      const { messages, tools } = JSON.parse(String(options.body));
      const { context, evidence_catalog } = JSON.parse(messages[1].content);
      const names = new Set(tools.map((tool: { function: { name: string } }) => tool.function.name));
      let call: [string, object] | undefined;
      if (names.has('FeedbackExtraction')) call = ['FeedbackExtraction', { items: [] }];
      else if (names.has('Analysis')) call = ['Analysis', {
        recipe_name: 'Review renewals', sufficient_information: true,
        rubrics: { criteria: [
          { id: 'report', description: 'Provide a report', source: 'agent_inference' },
          { id: 'risk', description: 'Identify all at-risk customers', source: 'agent_inference' },
        ] },
      }];
      else if (names.has('RecipeContent')) call = ['RecipeContent', {
        ...proposalFields(evidence_catalog), name: 'Review renewals', description: 'Review renewal risk.',
        instructions: 'Identify the inactive customers and write the requested report.',
      }];
      else if (names.has('Assessment')) {
        const read = messages.find((message: { role: string }) => message.role === 'tool');
        if (!read) call = ['read_evidence', { locator: 'test/risk.md' }];
        else {
          const verified = JSON.parse(read.content).text === expected;
          call = ['Assessment', {
            verifiable: true, scores: [
              { criterion_id: 'report', score: 1, evidence: 'test/risk.md' },
              { criterion_id: 'risk', score: verified ? 1 : null, status: verified ? 'verified' : 'unverified',
                evidence: verified ? 'The report identifies every inactive customer.' : 'No matching customer data.' },
            ],
            reason: verified ? 'The report lists the inactive accounts.' : 'Missing input.',
          }];
        }
      } else if (messages.length === 2) {
        const rows = context.test_task.instruction.split('\n').filter((row: string) => /^C\d+,/.test(row));
        const ids = rows.filter((row: string) => Number(row.split(',')[3]) >= 30)
          .map((row: string) => row.split(',')[0]);
        call = ['write_output', { path: 'risk.md', content: ids.join('\n') || 'Missing data' }];
      }
      return Response.json({ choices: [{
        finish_reason: call ? 'tool_calls' : 'stop', message: {
          role: 'assistant', content: call ? null : 'Done',
          tool_calls: call ? [{ id: 'call', type: 'function',
            function: { name: call[0], arguments: JSON.stringify(call[1]) } }] : [],
        },
      }] });
    });
    const job = await client.execution_create({ evidence: { context_path, files: [] }, idempotency_key: 'friday-authoring:risk' });
    await worker.run_pending();
    const result = await client.execution_get(job.id);
    assert.equal(result.status, 'completed', JSON.stringify(result.error));
    const [replayed] = result.test_results;
    const payload = (path: string) => JSON.parse(JSON.parse(readFileSync(path, 'utf8')).messages[1].content);
    const executor = payload(replayed.trace_path!);
    assert.deepEqual(executor.evidence_catalog, []);
    const instruction = executor.context.test_task.instruction;
    assert.equal(instruction.split('Original user request:\n')[1], renewal);
    assert.ok(!instruction.includes(command) && !instruction.includes('Historical analysis'));
    assert.equal(payload(replayed.evaluator_trace_path!).context.test_task.instruction, instruction);
    assert.equal(readFileSync(replayed.artifacts[0].path, 'utf8'), expected);
    assert.equal(replayed.status, 'passed');
    assert.equal(replayed.score, 1);
    assert.equal(result.result?.published, true);
    assert.equal((await client.recipe_get(result.recipe_id!)).active_version_id, result.recipe_version_id);
  });
}

test('Friday replay follows completed business turns across creation requests, without guessing by position', () => {
  const reply = assistant('done', 'Historical response.');
  const idle = { type: 'idle', outcome: 'succeeded' };
  const replay = (...messages: unknown[]) => replayUserRequest(JSON.stringify({ version: 1, feedback: '', messages }), 'friday');
  const previous = [user(prior), reply, idle, user(original), reply];
  for (const text of [command, '请帮我生成一个 Recipe！', '将上面的内容整理成配方', '/rsi', 'Create a Recipe']) {
    assert.equal(replay(...previous, idle, user(text), reply), original);
    assert.equal(replay(...previous, user(text, marked), reply), original);
  }
  assert.equal(replay(...previous, idle, user(command), reply, idle, user('确认创建', marked), reply), original);
  const mixed = `帮我生成Recipe吧，按下面数据处理：\n${renewal}`;
  for (const metadata of [undefined, marked]) {
    assert.equal(replay(...previous, idle, user(mixed, metadata), reply), mixed);
  }
  assert.equal(replay(...previous, idle, user('分析生成 Recipe 的成本和风险'), reply), '分析生成 Recipe 的成本和风险');
  assert.equal(replay(...previous, idle, { type: 'synthetic', metadata: { source: 'subagent' } }, reply,
    idle, user(command), reply), original);
  for (const invalid of [
    [user(original)], [user(original), { ...reply, error: 'failed' }], [user(original), reply, { ...idle, outcome: 'failed' }],
    [user('   '), reply], [user(original, { 'friday.client': 'other' }), reply], [{ type: 'synthetic' }, reply],
  ]) {
    assert.equal(replay(user(prior), reply, idle, ...invalid, user(command), reply), undefined);
  }
  assert.equal(replay(...previous, idle, user(command), { ...reply, finish: 'length' }), undefined);
});

test('a command without a source task reports how to supply one and cannot publish', async (t) => {
  const { client, evidence, run, replays } = fixture(t);
  writeFileSync(evidence.context_path, JSON.stringify({
    version: 1, feedback: '', messages: [user(command, marked), assistant('ack', 'Confirmed.')],
  }));
  const job = await client.execution_create({ evidence, idempotency_key: 'friday-authoring:missing' });
  await run();
  const result = await client.execution_get(job.id);
  assert.equal(result.test_results[0].status, 'unverifiable');
  assert.match(result.test_results[0].reason!, /input_text/);
  assert.equal(result.result?.published, false);
  assert.equal((await client.recipe_get(result.recipe_id!)).active_version_id, null);
  assert.deepEqual(replays, []);
});

const report = '用 Python 生成 2026 年 11 月销售报告，包含销售额、退款率和环比，保存为「11月销售报告.md」。';
const update = '这份recipe需要更新下，还需要输出英文版本的';

test('replay uses selected completed user turns in source order across languages and topic changes', () => {
  const reply = assistant('ok', 'Never copy this historical reply.');
  const idle = { type: 'idle', outcome: 'succeeded' };
  const transcript = (...messages: unknown[]) => JSON.stringify({ version: 1, feedback: '', messages });
  for (const [task, change, next] of [
    [report, update, '再加一张图'],
    ['Calculate tax for the attached invoices', 'Include exemptions too', 'Exclude refunds'],
    ['集計期間は先月です', '部署別にもお願いします', '小計も必要です'],
  ]) {
    const previous = [user(prior), reply, idle, user(task), reply, idle, user(command, marked), reply, idle];
    const turns = [...previous, user(change), reply, idle, user(next, marked), reply];
    const source = transcript(...turns);
    assert.deepEqual(replayTurns(source, 'friday').map((t) => t.index), [0, 3, 9, 12]);
    assert.equal(replayUserRequest(source, 'friday', [9, 3]), [task, change, next].join('\n\n'));
    for (const invalid of [[3, 3], [6], [4], [12], [100]]) {
      assert.equal(replayUserRequest(source, 'friday', invalid), undefined);
    }
    assert.equal(replayUserRequest(transcript(...turns, idle, user('Independent task'), reply), 'friday', []),
      'Independent task');
    assert.equal(replayUserRequest(transcript(...turns, idle,
      { type: 'synthetic', metadata: { source: 'subagent' } }, reply), 'friday', [9, 3]),
      [task, change, next].join('\n\n'));
    assert.equal(replayUserRequest(transcript(...turns, { type: 'idle', outcome: 'failed' },
      user('New'), reply), 'friday', [3]), undefined);
  }
});

for (const editing of [false, true]) {
  test(`deepseek-flash replay from a three-page transcript publishes a Recipe (${editing ? 'update' : 'new'})`, async (t) => {
    const { client, worker, evidence: { context_path } } = fixture(t, 'deepseek-flash');
    const binding = bindModelHeaders('http://127.0.0.1:1/v1', 'deepseek-flash', { Authorization: 'Bearer fixture' });
    const old = process.env[binding.name];
    process.env[binding.name] = binding.value;
    t.after(() => {
      if (old === undefined) delete process.env[binding.name];
      else process.env[binding.name] = old;
    });
    const idle = { type: 'idle', outcome: 'succeeded' };
    const request = editing ? report : '评审 Friday 正式发版准入条件，核对发布阻塞项，结论写入 review.md。';
    const turns = [user(request), assistant('draft', 'Historical draft'), idle, user(command, marked), assistant('saved', 'Saved')];
    if (editing) turns.push(idle, user(update), assistant('updated', 'Historical bilingual draft'));
    const transcript = (feedback: string) => JSON.stringify({ version: 1, messages: turns, feedback });
    writeFileSync(context_path, transcript('x'.repeat(17767 - transcript('').length)));
    const name = editing ? 'Sales review' : 'Release review';
    const path = join(context_path, '..', 'RECIPE.md');
    const previous = { name, description: 'Write the report', instructions: 'Produce the initial report.' };
    const markdown = `---\nname: ${name}\ndescription: ${previous.description}\n---\n${previous.instructions}`;
    writeFileSync(path, markdown);
    const base = editing ? worker.recipe_insert(previous, markdown) : undefined;
    const calls: string[] = [];
    let reads = 0;
    let forced = false;
    let rejected = false;
    const instructions = new Set<string>();
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const memory = memoryResponse(url, options);
      if (memory) return memory;
      const { model, messages, tools, tool_choice } = JSON.parse(String(options.body));
      assert.equal(model, 'deepseek-flash');
      const { context, evidence_catalog } = JSON.parse(messages[1].content);
      const names = new Set(tools.map((tool: any) => tool.function.name));
      let call: [string, object] | undefined;
      if (names.has('FeedbackExtraction')) call = ['FeedbackExtraction', { items: [] }];
      else if (names.has('Analysis') && names.has('read_evidence')) {
        const offsets = [0, 8192, 16384, 0, 4096];
        call = ['read_evidence', { locator: evidence_catalog.find((f: any) => f.role === 'context').locator,
          offset: offsets[reads] ?? 0, limit: ++reads <= 3 ? 8192 : 4096 }];
      } else if (names.has('Analysis')) {
        forced = tool_choice === 'required';
        if (editing) {
          assert.deepEqual(context.replay_turns, [{ index: 0, preview: request }, { index: 6, preview: update }]);
          assert.ok(tools[0].function.parameters.required.includes('replay_prior_turns'));
        }
        call = ['Analysis', { recipe_name: name, sufficient_information: true,
          ...(editing && { replay_prior_turns: [0] }), rubrics: {
          criteria: [{ id: 'report', description: 'Deliver requested report', source: 'agent_inference' }],
        } }];
      } else if (names.has('RecipeContent')) {
        call = ['RecipeContent', { ...proposalFields(evidence_catalog), name, description: 'Check output',
          instructions: 'Write the report in all requested languages.' }];
      } else if (names.has('Assessment')) {
        instructions.add(context.test_task.instruction);
        const incumbent = context.recipe.instructions.includes(previous.instructions);
        call = ['Assessment', { verifiable: true, reason: 'Checked the file', scores: [
          { criterion_id: 'report', score: incumbent ? 0.5 : 1, evidence: 'Report' },
        ] }];
      } else if (names.has('write_output')) {
        instructions.add(context.test_task.instruction);
        if (!rejected) {
          rejected = true;
          return Response.json({ choices: [{ message: {}, finish_reason: 'stop' }] });
        }
        if (messages.length === 2) {
          const bilingual = context.test_task.instruction.includes(update) && !context.recipe.instructions.includes(previous.instructions);
          call = ['write_output', { path: editing ? '11月销售报告.md' : 'review.md', content: bilingual ? '销售报告 / Sales report' : 'Review' }];
        }
      } else assert.fail('Unexpected stage');
      calls.push(call?.[0] ?? 'done');
      return Response.json({ choices: [{ finish_reason: call ? 'tool_calls' : 'stop',
        message: { role: 'assistant', content: call ? null : 'Done',
          tool_calls: call ? [{ id: 'call', type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] : [] },
      }] });
    });
    const job = await client.execution_create({
      evidence: { context_path, files: [] }, idempotency_key: 'friday-authoring:three-pages',
      ...(base && { recipe_reference: { path, recipe_id: base.id } }),
    });
    await worker.run_pending();
    const result = await client.execution_get(job.id);
    assert.equal(result.status, 'completed', JSON.stringify({ error: result.error, calls }));
    assert.equal(reads, 5);
    assert.ok(forced);
    const [test] = result.test_results;
    assert.equal(test.status, 'passed', JSON.stringify(test.error));
    const trace = JSON.parse(readFileSync(test.trace_path!, 'utf8'));
    assert.equal(trace.initial_request_retry.subreason, 'invalid_envelope');
    assert.deepEqual(JSON.parse(trace.messages[1].content).evidence_catalog, []);
    const frozen = JSON.parse(readFileSync(join(test.trace_path!, '..', 'test-input.json'), 'utf8')).test_task.instruction;
    assert.deepEqual([...instructions], [frozen]);
    assert.equal(frozen.split('Original user request:\n')[1], request + (editing ? '\n\n' + update : ''));
    assert.equal(readFileSync(test.artifacts[0].path, 'utf8'), editing ? '销售报告 / Sales report' : 'Review');
    assert.equal(result.result?.published, true);
    if (base) assert.equal(result.recipe_id, base.id);
    assert.equal((await client.recipe_get(result.recipe_id!)).active_version_id, result.recipe_version_id);
  });
}
