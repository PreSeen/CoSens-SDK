import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RSIClient } from '../src/rsi/client.js';
import { digest, inlineReplayText } from '../src/rsi/materials.js';
import { ChatRuntime } from '../src/rsi/runtime.js';

function setup(t: TestContext, responses = false, recursion_limit = 40, text = 'unique trace text') {
  const data_dir = mkdtempSync(join(tmpdir(), 'rsi-assessment-'));
  const api_key_env = 'RSI_ASSESSMENT_FIXTURE';
  process.env[api_key_env] = 'fixture';
  const client = new RSIClient({ data_dir, auto_start: false, config: {
    model: { model: 'fixture', base_url: 'http://127.0.0.1:1/v1' + (responses ? '/responses' : ''), api_key_env },
    recursion_limit,
  } });
  t.after(() => {
    client.close();
    delete process.env[api_key_env];
    rmSync(data_dir, { recursive: true, force: true });
  });
  const path = join(data_dir, 'executor-trace.json');
  writeFileSync(path, text);
  const { files } = client.material_create({ manifest: { files: [{ path, role: 'input' }] } });
  const requests: any[] = [];
  function model(call: (turn: number, names: string[]) => [string, object][]) {
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(String(init.body));
      requests.push(body);
      const calls = call(requests.length, body.tools.map((tool: any) => (tool.function ?? tool).name));
      const output = calls.map(([name, args], i) => ({
        type: 'function_call', call_id: 'call-' + requests.length + '-' + i, name, arguments: JSON.stringify(args),
      }));
      return Response.json(responses ? { output } : { choices: [{ message: {
        role: 'assistant', tool_calls: output.map(({ call_id, name, arguments: args }) => ({
          id: call_id, type: 'function', function: { name, arguments: args },
        })),
      } }] });
    });
  }
  const runtime = new ChatRuntime(client, 'fixture', () => {});
  const trace = join(data_dir, 'trace.json');
  const workspace = join(data_dir, 'outputs');
  return {
    requests, model, locator: files[0].locator,
    diagnose: () => runtime.diagnose({ rules: [{ id: 'change' }] }),
    trace: () => JSON.parse(readFileSync(trace, 'utf8')),
    execute: (context = {}) => {
      mkdirSync(workspace);
      return runtime.execute(context, files, workspace, trace);
    },
    read: (args: object = {}): [string, object] => ['read_evidence', { locator: files[0].locator, ...args }],
    assess: (context = {}) => runtime.assess(context, files, trace, () => true),
    analyze: (context = {}) => runtime.analyze(context, files, trace),
    generate: (verified: boolean, recipe = false) => runtime.generate({}, recipe
      ? [{ ...files[0], role: 'recipe' }]
      : verified
      ? [{ ...files[0], role: 'artifact', verify_json_as: 'result.json' }]
      : files, trace),
  };
}

test('Analysis exposes inline evidence fields and rejects misplaced citations and nested fields', async (t) => {
  const { model, requests, analyze } = setup(t);
  const criterion = { id: 'a', description: 'Match', source: 'task' };
  const valid = { recipe_name: 'Match', sufficient_information: true, rubrics: { criteria: [criterion] } };
  model((turn) => [['Analysis', turn === 1 ? { ...valid, rubrics: { criteria: [{ ...criterion, evidence_refs: [] }] } }
    : turn === 2 ? { ...valid, rubrics: JSON.stringify({ ...valid.rubrics, task_presentation: {} }) } : valid]]);
  await analyze();
  assert.equal(requests.length, 3);
  const schema = requests[0].tools.at(-1).function.parameters;
  assert.doesNotMatch(JSON.stringify(schema), /"\$(ref|defs)"/);
  assert.equal(schema.properties.rubrics.properties.criteria.items.properties.evidence.items.properties.locator.type, 'string');
  const prompt = requests[0].messages[0].content;
  assert.match(prompt, /native JSON/i);
  assert.match(prompt, /task_presentation.*attribution.*rubrics/);
  assert.match(prompt, /criteria.*evidence.*evidence_refs/);
});

const assessment = { verifiable: false, reason: 'Missing evidence', scores: [] };
const write = (content: string): [string, object] => ['write_output', { path: 'answer.txt', content }];
const readOutput: [string, object] = ['read_output', { path: 'answer.txt' }];
const stoppedSummary = 'Stopped after repeated tool results. Evaluate the existing files and trace; completion was not confirmed.';

for (const responses of [false, true]) {
  test('executor stops alternating repeated reads and writes (' + (responses ? 'Responses' : 'Chat') + ')', async (t) => {
    const { model, requests, read, execute, trace } = setup(t, responses, 5);
    model((turn) => turn === 1 ? [write('answer'), readOutput, read()]
      : turn % 2 === 0 ? [write('answer')] : [readOutput, read()]);
    const result = await execute();
    assert.equal(requests.length, 3);
    assert.deepEqual((requests[2].messages ?? requests[2].input).at(-1), {
      role: 'user',
      content: 'No new evidence or output was produced. Finish with a summary now, or use a tool only to inspect new evidence or correct a deliverable.',
    });
    const recorded = trace();
    assert.equal(recorded.stop_reason, 'repeated_tool_results');
    assert.equal(recorded.reads.length, 2);
    assert.deepEqual(result, { summary: stoppedSummary, reads: recorded.reads });
  });

  test('two stale evaluator turns force Assessment only, including equivalent reads (' + (responses ? 'Responses' : 'Chat') + ')', async (t) => {
    const { model, requests, read, assess } = setup(t, responses);
    model((turn, names) => names.length === 1 ? [['Assessment', assessment]]
      : turn === 1 ? [read({ limit: 6 }), read({ offset: 6 })]
      : turn === 2 ? [read({ query: 'trace' }), read({ offset: 2, limit: 8 })]
      : [read({ query: 'missing' })]);
    assert.deepEqual(await assess(), assessment);
    assert.equal(requests.length, 4);
    const last = requests.at(-1);
    assert.equal(last.tool_choice, 'required');
    assert.match(JSON.stringify(last), /verifiable=false/);
    assert.equal(JSON.stringify(last).split('unique trace text').length, 1);
  });
}

test('one new result anywhere in a tool turn resets executor repetition', async (t) => {
  const { model, requests, execute, trace } = setup(t, false, 8);
  model((turn) => turn <= 2 ? [write('a'), readOutput]
    : turn === 3 ? [write('a'), write('b')]
    : turn === 4 ? [write('b')] : [readOutput]);
  await execute();
  assert.equal(requests.length, 7);
  assert.deepEqual(requests.slice(1).map((request) => request.messages.at(-1).role),
    ['tool', 'user', 'tool', 'user', 'tool', 'user']);
  assert.equal(trace().messages.at(-1).content, 'b');
});

test('scripts and unknown tools clear executor result history and preserve run receipts', async (t) => {
  const { model, requests, execute, trace } = setup(t, false, 10);
  model((turn) => turn === 3 ? [['run_typescript', { path: 'scripts/missing.ts' }]]
    : turn === 6 ? [['unknown', {}]] : [write('a')]);
  const result = await execute();
  assert.equal(requests.length, 9);
  const recorded = trace();
  assert.equal(recorded.typescript_runs[0].status, 'rejected');
  assert.deepEqual(result, { summary: stoppedSummary, reads: [], typescript_runs: recorded.typescript_runs });
});

test('executor can revisit long pages hidden before first delivery', async (t) => {
  const { model, requests, read, execute } = setup(t, false, 6, 'first' + 'x'.repeat(9000));
  model((turn) => turn === 1 ? [read({ limit: 5 }), read({ offset: 5, limit: 5 }), read({ offset: 10, limit: 5 })]
    : [read({ limit: 5 })]);
  await execute();
  assert.equal(requests.length, 4);
  assert.equal(JSON.parse(requests[1].messages.at(-3).content).text_omitted, true);
  assert.equal(JSON.parse(requests[2].messages.at(-1).content).text, 'first');
});

test('novel executor results retain the existing tool budget', async (t) => {
  const { model, requests, execute, trace } = setup(t, false, 4);
  model((turn) => [write(String(turn))]);
  await assert.rejects(execute(), { code: 'invalid_model_output' });
  assert.equal(requests.length, 4);
  assert.equal(trace().stop_reason, 'model_tool_limit');
});

test('new evaluator ranges reset stale turns and the final budget slot is reserved', async (t) => {
  const { model, requests, read, assess } = setup(t, false, 6);
  model((turn, names) => names.length === 1 ? [['Assessment', assessment]]
    : [read({ offset: Math.floor((turn - 1) / 2), limit: 1 })]);
  assert.deepEqual(await assess(), assessment);
  assert.equal(requests.length, 6);
  assert.equal(requests.at(-1).tool_choice, 'required');
});

test('an evaluator ignoring forced submission cannot keep reading or fabricate an assessment', async (t) => {
  const { model, requests, read, assess } = setup(t);
  model(() => [read()]);
  await assert.rejects(assess(), { code: 'invalid_model_output' });
  assert.equal(requests[3].tools.length, 1);
  assert.ok(requests.length <= 6);
});

test('pages compacted before first delivery stay readable', async (t) => {
  const { model, requests, read, assess } = setup(t, false, 8, 'first' + 'x'.repeat(9000));
  model((turn) => turn === 1 ? [read({ limit: 5 }), read({ offset: 5, limit: 5 }), read({ offset: 10, limit: 5 })]
    : turn === 2 ? [read({ limit: 5 })] : [['Assessment', assessment]]);
  await assess();
  assert.equal(JSON.parse(requests[1].messages.at(-3).content).text_omitted, true);
  assert.equal(JSON.parse(requests[2].messages.at(-1).content).text, 'first');
});


test('only a confirmed reference requires an exact JSON field set during generation', async (t) => {
  const { generate, requests, model } = setup(t);
  model(() => [['RecipeContent', {
    name: 'Example', description: 'Describe it', instructions: 'Inspect the report.',
    no_action: true, patterns: [], rules: [],
  }]]);
  await generate(false);
  await generate(true);
  assert.doesNotMatch(requests[0].messages[0].content, /exact JSON field set/);
  assert.match(requests[1].messages[0].content, /exact JSON field set/);
});

test('executor explains invalid tool fields without echoing their values', async (t) => {
  const { model, requests, execute } = setup(t);
  model(() => [['write_output', { content: { token: 'private-value' } }]]);
  await execute();
  const message = requests[1].messages.at(-1).content;
  assert.match(message, /path/);
  assert.match(message, /content/);
  assert.doesNotMatch(message, /private-value|token/);
  assert.match(requests[0].messages[0].content, /Do not apply when/i);
  assert.doesNotMatch(requests[0].messages[0].content, /strict_json|package_read_only/);
});

test('current host constraints give the executor concrete JSON and package instructions', async (t) => {
  const { model, requests, execute } = setup(t);
  model(() => [write('done')]);
  await execute({ environment_constraints: ['strict_json', 'package_read_only'] });
  const prompt = requests[0].messages[0].content;
  assert.match(prompt, /raw JSON/);
  assert.match(prompt, /separate file/);
  assert.match(prompt, /staged files unchanged/);
});

test('diagnosis can submit only a structured regression result and cannot open files or write traces', async (t) => {
  const { model, requests, diagnose, trace } = setup(t);
  const diagnosis = { drop_rule_ids: ['change'], reason: 'Test the overlapping condition.' };
  model(() => [['RegressionDiagnosis', diagnosis]]);
  assert.deepEqual(await diagnose(), diagnosis);
  assert.deepEqual(requests[0].tools.map((tool: any) => tool.function.name), ['RegressionDiagnosis']);
  assert.throws(trace, { code: 'ENOENT' });
});

test('confirmation inlines only bounded text and keeps the evidence tool', async (t) => {
  for (const text of ['small', 'x'.repeat(8193), '"'.repeat(5000), '\0']) {
    const { model, requests, assess } = setup(t, false, 40, text);
    model(() => [['Assessment', assessment]]);
    for (const confirmation of [false, true]) {
      await assess({ confirmation });
      const request = requests.at(-1);
      const payload = JSON.parse(request.messages[1].content);
      assert.equal(payload.context.confirmation, undefined);
      assert.equal(payload.evidence_catalog[0].text, confirmation && text === 'small' ? text : undefined);
      assert.equal(request.tools[0].function.name, 'read_evidence');
    }
  }
});

test('confirmation shares one budget, excludes answer keys and verifies snapshot integrity', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-confirm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'input');
  const data = Buffer.alloc(4096, 'x');
  writeFileSync(path, data);
  const file = { path, snapshot: path, role: 'input', description: '', size: data.length, sha256: digest(data) };
  const files = [{ ...file, role: 'artifact' }, { ...file, verify_json_as: 'result.json' }, file, file]
    .map((item, i) => ({ ...item, locator: String(i) }));
  const catalog = files.map(({ locator }) => ({ locator }));
  inlineReplayText(files, catalog, false);
  assert.deepEqual(catalog, [{ locator: '0' }, { locator: '1' }, { locator: '2', text: data.toString() }, { locator: '3' }]);
  writeFileSync(path, Buffer.alloc(4096, 'y'));
  assert.throws(() => inlineReplayText(files, catalog, false), /integrity/);
});

test('generation corrects a recipe citation before accepting a pattern', async (t) => {
  const { model, requests, generate, locator } = setup(t);
  const pattern = { id: 'p', kind: 'failure_pattern', situation: 'test', root_cause: 'cause',
    action: 'verify', evidence_locators: [locator] };
  model((turn) => [['RecipeContent', {
    name: 'Example', description: 'Check results.', instructions: 'Inspect outputs.',
    no_action: true, patterns: turn === 1 ? [pattern] : [], rules: [],
  }]]);
  await generate(false, true);
  assert.equal(requests.length, 2);
  const message = requests[1].messages.at(-1).content;
  assert.match(message, /patterns\.0\.evidence_locators/);
  assert.ok(!message.includes(locator));
});

const analysis = { recipe_name: 'Release review', sufficient_information: true,
  rubrics: { criteria: [{ id: 'gate', description: 'Check blockers', source: 'agent_inference' }] } };

test('analysis keeps a three-page conversation visible and bounds rereads with changed offsets', async (t) => {
  const text = 'a'.repeat(8192) + 'b'.repeat(8192) + 'c'.repeat(1383);
  const { model, requests, analyze, read, trace } = setup(t, false, 40, text);
  // The first five reads of a 26-read incident, including a switch to half pages.
  const ranges = [[0, 8192], [8192, 8192], [16384, 8192], [0, 4096], [4096, 4096]];
  model((turn, names) => {
    if (names.length === 1) return [['Analysis', analysis]];
    const [offset, limit] = ranges[turn - 1] ?? [0, 8192];
    return [read({ offset, limit })];
  });
  await analyze();
  assert.equal(requests.length, 6);
  assert.equal(trace().reads.length, 5);
  assert.match(requests[4].messages.at(-1).content, /no new evidence/);
  const last = requests.at(-1);
  assert.equal(last.tool_choice, 'required');
  assert.deepEqual(last.tools.map((tool: any) => tool.function.name), ['Analysis']);
  const texts = last.messages.filter((m: any) => m.role === 'tool').map((m: any) => JSON.parse(m.content).text);
  assert.equal(texts.join(''), text);
});

test('analysis counts new ranges even after repeated reads and hidden pages', async (t) => {
  const { model, requests, analyze, read } = setup(t, false, 12, 'x'.repeat(50000));
  model((turn) => {
    if (turn === 1) return Array.from({ length: 5 }, (_, i) => read({ offset: i * 8192 }));
    if (turn === 2 || turn === 4) return [read({ offset: 8192 })];
    if (turn === 3) return [read()];
    return [['Analysis', analysis]];
  });
  await analyze();
  assert.equal(requests.length, 5);
  assert.equal(requests.at(-1).tool_choice, 'auto');
  assert.equal(JSON.parse(requests[1].messages.filter((m: any) => m.role === 'tool')[0].content).text_omitted, true);
});

test('executor retries one rejected initial response without repeating a tool', async (t) => {
  const { execute, trace } = setup(t);
  let count = 0;
  const action = { id: 'sensitive-id', type: 'function', function: { name: 'write_output',
    arguments: JSON.stringify({ path: 'answer.txt', content: 'once' }) } };
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    return Response.json({ choices: [{ finish_reason: count === 1 ? 'tool_calls' : 'stop',
      message: count === 1 ? { role: 'assistant', tool_calls: [action, action] }
        : { role: 'assistant', content: 'Done' } }] });
  });
  await execute();
  assert.equal(count, 2);
  const record = trace();
  assert.equal(record.initial_request_retry.subreason, 'duplicate_tool_call_id');
  assert.equal(record.initial_request_retry.finish_reason, 'tool_calls');
  assert.ok(!JSON.stringify(record).includes('sensitive-id'));
  assert.ok(!record.messages.some((m: any) => m.role === 'tool'));
});

test('a malformed response after a tool ran is never retried', async (t) => {
  const { execute, trace } = setup(t);
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => ++count === 1 ? Response.json({ choices: [{ message: {
    role: 'assistant', tool_calls: [{ id: 'call', type: 'function',
      function: { name: 'write_output', arguments: JSON.stringify({ path: 'answer.txt', content: 'once' }) } }],
  } }] }) : new Response('{'));
  await assert.rejects(execute(), { subreason: 'unreadable_json' });
  assert.equal(count, 2);
  assert.equal(trace().messages.filter((m: any) => m.role === 'tool').length, 1);
});

for (const [finish, reason, attempts] of [
  ['length', 'output_truncated', 1],
  ['content_filter', 'content_filtered', 1],
  ['stop', 'empty_response', 2],
] as const) {
  test(`initial executor response ${finish} uses at most ${attempts} attempt(s)`, async (t) => {
    const { execute, trace } = setup(t);
    let count = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      count++;
      return Response.json({ choices: [{ finish_reason: finish, message: { role: 'assistant', content: null } }] });
    });
    await assert.rejects(execute(), { code: 'invalid_model_output', subreason: reason, finish_reason: finish });
    assert.equal(count, attempts);
    assert.equal(trace().messages.length, 2);
  });
}

test('analysis budgets retained text by volume across different chunk sizes', async (t) => {
  const text = 'x'.repeat(100000);
  const { model, requests, analyze, read } = setup(t, false, 40, text);
  const sizes = [512, 300, 4000, 512, 8000, 7200, 100, 6450, 2900, 7000, 6400];
  let offset = 0;
  model((turn) => {
    const limit = sizes[turn - 1];
    if (!limit) return [['Analysis', analysis]];
    const call = read({ offset, limit });
    offset += limit;
    return [call];
  });
  await analyze();
  for (const [turn, request] of requests.entries()) {
    const pages = request.messages.filter((m: any) => m.role === 'tool').map((m: any) => JSON.parse(m.content));
    const visible = pages.filter((p: any) => p.text);
    const retained = visible.reduce((n: number, p: any) => n + p.text.length, 0);
    assert.ok(retained <= 32 * 1024);
    if (turn === 8) assert.equal(visible.length, 8);
    if (turn && retained < offset) assert.equal(visible.at(-1).end_offset, sizes.slice(0, turn).reduce((a, b) => a + b));
  }
});

test('analysis corrects duplicate and unauthorized replay selections before accepting a grounded selection', async (t) => {
  const { model, analyze, requests } = setup(t);
  model((turn) => [['Analysis', { ...analysis, replay_prior_turns: [[2, 2], [1], [2]][turn - 1] }]]);
  const result = await analyze({ replay_turns: [{ index: 2, preview: 'Task' }, { index: 7, preview: 'Change' }] });
  assert.equal(requests.length, 3);
  assert.deepEqual((result as { replay_prior_turns: number[] }).replay_prior_turns, [2]);
});
