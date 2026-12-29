import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RSIClient } from '../src/rsi/client.js';
import { digest, EVIDENCE_PAGE_CHARS, inlineReplayText } from '../src/rsi/materials.js';
import { ChatRuntime } from '../src/rsi/runtime.js';

function setup(t: TestContext, responses = false, recursion_limit = 40, text = 'unique trace text', alias?: string) {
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
  if (alias) files.push({ ...files[0], locator: alias });
  const requests: any[] = [];
  function model(call: (turn: number, names: string[]) => [string, object][]) {
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(String(init.body));
      requests.push(body);
      const calls = call(requests.length, body.tools.map((tool: any) => (tool.function ?? tool).name));
      const output = calls.map(([name, args], i) => ({
        // Some providers number calls from zero on each turn.
        type: 'function_call', call_id: 'call-' + i, name, arguments: JSON.stringify(args),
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
    feedback: () => runtime.extract_feedback([{ ...files[0], role: 'context' }], trace),
    analyze: (context = {}) => runtime.analyze(context, files, trace),
    generate: (verified: boolean, recipe = false) => runtime.generate({}, recipe
      ? [{ ...files[0], role: 'recipe' }]
      : verified
      ? [{ ...files[0], role: 'artifact', verify_json_as: 'result.json' }]
      : files, trace),
  };
}

const criterion = { id: 'a', description: 'Match', source: 'task' };
const analysis = { recipe_name: 'Match', sufficient_information: true, rubrics: { criteria: [criterion] } };

test('Analysis exposes inline evidence fields and rejects misplaced citations and nested fields', async (t) => {
  const { model, requests, analyze } = setup(t);
  model((turn) => [['Analysis', turn === 1 ? { ...analysis, rubrics: { criteria: [{ ...criterion, evidence_refs: [] }] } }
    : turn === 2 ? { ...analysis, rubrics: JSON.stringify({ ...analysis.rubrics, task_presentation: {} }) } : analysis]]);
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
  for (const name of ['Analysis', 'FeedbackExtraction']) {
    test(name + ' limits repeated reads to three turns (' + (responses ? 'Responses' : 'Chat') + ')', async (t) => {
      const text = 'x'.repeat(responses ? 16_385 : 128);
      const { model, requests, read, analyze, feedback, trace } = setup(t, responses, 40, text);
      model((turn, names) => {
        if (turn < 4) {
          assert.ok(names.includes('read_evidence'));
          return [read()];
        }
        assert.deepEqual(names, [name]);
        return [[name, name === 'Analysis' ? analysis : { items: [] }]];
      });
      await (name === 'Analysis' ? analyze() : feedback());
      assert.equal(trace().reads.length, 3);
      const warning = (requests[2].messages ?? requests[2].input).at(-1).content;
      assert.match(warning, /No new evidence/i);
      assert.match(warning, /next_offset/);
      assert.ok(warning.includes(name));
      const last = requests[3];
      assert.equal(last.tool_choice, 'auto');
      const prompt = (last.messages ?? last.input).at(-1).content;
      assert.match(prompt, /two consecutive turns/i);
      assert.ok(prompt.includes(name));
      assert.equal(JSON.stringify(last).split(text.slice(0, EVIDENCE_PAGE_CHARS)).length, 2);
    });
  }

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

test('analysis starts with fresh coverage after extracting feedback for the same file', async (t) => {
  const { model, requests, read, feedback, analyze } = setup(t);
  model((turn) => {
    if (turn <= 3 || turn === 5) return [read()];
    if (turn === 4) return [['FeedbackExtraction', { items: [] }]];
    return [['Analysis', { sufficient_information: true, rubrics: analysis.rubrics }]];
  });
  await feedback();
  await analyze({ recipe_name: 'Match' });
  assert.equal(requests[5].messages.at(-1).role, 'tool');
  assert.equal(JSON.parse(requests[5].messages.at(-1).content).text, 'unique trace text');
});

test('analysis rejects mixed submissions and further reads once only Analysis is available', async (t) => {
  const { model, requests, read, analyze, trace } = setup(t);
  model((turn) => turn === 4 ? [['Analysis', analysis], read()]
    : turn === 5 ? [['Analysis', {}]] : [read()]);
  await assert.rejects(analyze(), { code: 'invalid_model_output' });
  assert.equal(requests.length, 6);
  assert.equal(trace().reads.length, 3);
  assert.equal(trace().structured_output_attempts, 3);
});

for (const revisit of [{}, { offset: 2, limit: 50 }, { query: 'red', limit: 8 }]) {
  test('analysis keeps the correction visible on reread ' + JSON.stringify(revisit), async (t) => {
    const n = EVIDENCE_PAGE_CHARS;
    const { model, requests, read, analyze } = setup(t, false, 40, 'Use red'.padEnd(n, ' ') + 'x'.repeat(n) + 'Use blue');
    const reads = [read(), read({ offset: n }), read({ offset: 2 * n }), read(), read(revisit)];
    model((turn, names) => {
      if (turn <= reads.length) {
        assert.ok(names.includes('read_evidence'));
        return [reads[turn - 1]];
      }
      assert.deepEqual(names, ['Analysis']);
      const correction = requests.at(-1).messages.find((m: any) => m.role === 'tool' && m.content.includes('Use blue'));
      const description = correction ? 'Use blue' : 'Use red';
      return [['Analysis', { ...analysis, rubrics: { criteria: [{ ...criterion, description }] } }]];
    });
    const result = await analyze() as typeof analysis;
    assert.equal(result.rubrics.criteria[0].description, 'Use blue');
    assert.equal(requests.length, 6);
    const pages = requests.at(-1).messages.filter((m: any) => m.role === 'tool').map((m: any) => JSON.parse(m.content));
    assert.deepEqual(pages.map((page: any) => page.text?.trim()), [undefined, undefined, 'Use blue', 'Use red', undefined]);
    assert.equal(pages.at(-1).text_omitted, true);
    if (revisit.query) assert.equal(pages.at(-1).match_offset, 4);
  });
}

test('analysis refreshes the containing page in a batch per locator', async (t) => {
  const other = 'test/other.txt';
  const { model, requests, read, analyze } = setup(t, false, 40, '0123456789'.repeat(1000), other);
  const turns = [
    [read({ limit: 8 }), read({ locator: other, limit: 8 }), read({ offset: 2, limit: 3 })],
    [read({ query: 'missing' })],
    [read({ offset: 6, limit: 4 })],
    [read({ locator: other, offset: 1, limit: 2 })],
    [read({ locator: other, offset: 1, limit: 1 })],
  ];
  model((turn, names) => {
    if (turn <= turns.length) {
      assert.ok(names.includes('read_evidence'));
      return turns[turn - 1];
    }
    assert.deepEqual(names, ['Analysis']);
    return [['Analysis', analysis]];
  });
  await analyze();
  const pages = (turn: number) => requests[turn].messages
    .filter((m: any) => m.role === 'tool').map((m: any) => JSON.parse(m.content));
  assert.deepEqual(pages(1).map((p: any) => p.text), ['01234567', '01234567', undefined]);
  assert.equal(pages(1)[2].text_omitted, true);
  // The subset refreshed the first page. Partial overlap adds two characters and resets the warning.
  assert.equal(pages(3)[0].text, '01234567');
  assert.equal(pages(3)[1].text_omitted, true);
  assert.equal(pages(3).at(-1).text, '6789');
  assert.equal(requests[3].messages.at(-1).role, 'tool');
  // Previously seen characters can reappear after eviction without resetting the counter.
  assert.equal(pages(4).at(-1).text, '12');
});

test('analysis counts a hidden page on first delivery and treats covered searches and misses as stale', async (t) => {
  const { model, requests, read, analyze } = setup(t, false, 40, 'first' + 'x'.repeat(9000));
  const turns = [
    [read({ limit: 5 }), read({ offset: 5, limit: 5 }), read({ offset: 10, limit: 5 })],
    [read({ query: 'missing' })],
    [read({ limit: 5 }), read({ query: 'missing' })],
    [read({ query: 'first', limit: 8 })],
    [read({ query: 'missing' })],
  ];
  model((turn, names) => {
    if (turn <= turns.length) return turns[turn - 1];
    assert.deepEqual(names, ['Analysis']);
    return [['Analysis', analysis]];
  });
  await analyze();
  assert.equal(requests.length, 6);
  assert.equal(JSON.parse(requests[1].messages.at(-3).content).text_omitted, true);
  assert.equal(JSON.parse(requests[3].messages.at(-2).content).text, 'first');
});

test('analysis reserves the final turn even when each page adds evidence', async (t) => {
  const { model, requests, read, analyze } = setup(t, false, 4);
  model((turn, names) => names.length === 1 ? [['Analysis', analysis]] : [read({ offset: turn - 1, limit: 1 })]);
  await analyze();
  assert.equal(requests.length, 4);
  assert.equal(requests.at(-1).tool_choice, 'auto');
});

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
