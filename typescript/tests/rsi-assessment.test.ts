import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RSIClient } from '../src/rsi/client.js';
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
  return {
    requests, model,
    read: (args: object = {}): [string, object] => ['read_evidence', { locator: files[0].locator, ...args }],
    assess: () => runtime.assess({}, files, trace, () => true),
    analyze: () => runtime.analyze({}, files, trace),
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

for (const responses of [false, true]) {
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
