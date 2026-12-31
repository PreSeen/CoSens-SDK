import { proposalFields, memoryResponse } from './experience-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RSIClient as QueueClient } from '../src/rsi/client.js';
import { RSIClient } from '../src/rsi/index.js';
import { bindModelHeaders } from '../src/rsi/model-headers.js';
import { requestCompletion } from '../src/rsi/chat-completions.js';
import { ModelConfigSchema } from '../src/rsi/models.js';
import { failureDetails, readModelError } from '../src/rsi/model-error.js';

type ResponsesInput = {
  role?: string;
  type?: string;
  content?: string;
  call_id?: string;
  output?: string;
};

type ResponsesRequest = {
  model: string;
  max_output_tokens: number;
  store: boolean;
  include: string[];
  tools: Array<{ type: string; name: string; strict: boolean }>;
  input: ResponsesInput[];
};

function fixture(t: TestContext) {
  const data_dir = mkdtempSync(join(tmpdir(), 'cosens-rsi-model-transport-'));
  const base_url = 'http://127.0.0.1:1/v1';
  const model_id = 'gpt-6.2-sol';
  const api_key = 'fixture-provider-credential';
  const binding = bindModelHeaders(base_url, model_id, { Authorization: `Bearer ${api_key}` });
  const previous = process.env[binding.name];
  process.env[binding.name] = binding.value;
  const client = new RSIClient({
    data_dir, base_url, model_id, api_key, config: { auto_start: false, max_tokens: 4096 },
  });
  const worker = new QueueClient({ data_dir, auto_start: false });
  const context_path = join(data_dir, 'context.txt');
  writeFileSync(context_path, 'Please summarize this work.');
  t.after(() => {
    client.close();
    worker.close();
    if (previous === undefined) delete process.env[binding.name];
    else process.env[binding.name] = previous;
    rmSync(data_dir, { recursive: true, force: true });
  });
  return { client, worker, context_path, api_key };
}

function toolCall(name: string, args: object, call_id: string) {
  return { type: 'function_call', name, arguments: JSON.stringify(args), id: `fc_${call_id}`, call_id };
}

test('GPT-6.3 selects Responses directly and keeps existing model routes', async (t) => {
  const base_url = 'https://models.example/v1';
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(String(url));
    return Response.json({ error: { code: 'unsupported_parameter' } }, { status: 400 });
  });
  for (const [model, path] of [
    ['gpt-6.3', 'responses'],
    ['gpt-6.3-astra', 'responses'],
    ['gpt-6.3-sol', 'responses'],
    ['openai/GPT-6.3-Astra-2026-12-31', 'responses'],
    ['gpt-6.3-2026-12-31', 'responses'],
    ['gpt-6.2-sol', 'responses'],
    ['gpt-6.2-astra', 'responses'],
    ['gpt-6.2', 'chat/completions'],
    ['gpt-6.30', 'chat/completions'],
    ['deepseek-flash', 'chat/completions'],
  ]) {
    const config = ModelConfigSchema.parse({ model, base_url });
    await assert.rejects(requestCompletion(config, {}, [], []));
    assert.deepEqual(requests.splice(0), [base_url + '/' + path], model);
  }
});

test('GPT-6.2 Sol Recipe analysis and generation use Responses function calling', async (t) => {
  const { client, worker, context_path } = fixture(t);
  const requests: Array<{ url: string; body: ResponsesRequest }> = [];
  const reasoning = { type: 'reasoning', id: 'rs_analysis', summary: [], encrypted_content: 'fixture-encrypted' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const memory = memoryResponse(url, options);
    if (memory) return memory;
    const body = JSON.parse(String(options.body)) as ResponsesRequest;
    requests.push({ url: String(url), body });
    if (!String(url).endsWith('/v1/responses')) {
      return Response.json({ error: { code: 'unsupported_parameter', param: 'tools' } }, { status: 400 });
    }

    const names = new Set(body.tools.map((tool) => tool.name));
    const output: object[] = [];
    if (names.has('FeedbackExtraction')) {
      output.push(toolCall('FeedbackExtraction', { items: [] }, 'feedback'));
    } else if (names.has('Analysis')) {
      const user = body.input.find((item) => item.role === 'user');
      assert.ok(user?.content);
      const source = JSON.parse(user.content).evidence_catalog[0];
      const priorResult = body.input.some((item) => item.type === 'function_call_output');
      if (!priorResult) {
        output.push(reasoning, toolCall('read_evidence', { locator: source.locator }, 'analysis_read'));
      } else {
        output.push(toolCall('Analysis', {
          recipe_name: 'Summarize work',
          sufficient_information: true,
          rubrics: { criteria: [{
            id: 'summary', description: 'Summarize the supplied information', source: 'task',
            evidence: [{ material_id: source.material_id, locator: source.locator }],
          }] },
        }, 'analysis_final'));
      }
    } else if (names.has('RecipeContent')) {
      output.push(toolCall('RecipeContent', {
        ...proposalFields(JSON.parse(body.input.find((item) => item.role === 'user')!.content!).evidence_catalog),
        name: 'Summarize work', description: 'Extract the main points', instructions: 'Write a short summary.',
      }, 'generate'));
    } else {
      output.push({ type: 'message', id: 'msg_final', status: 'completed', role: 'assistant', content: [
        { type: 'output_text', text: 'Replay ended.', annotations: [] },
      ] });
    }
    return Response.json({ id: 'resp_fixture', status: 'completed', output });
  });

  const execution = await client.execution_create({ evidence: { context_path, files: [] }, idempotency_key: 'responses' });
  await worker.run_pending();
  const completed = await client.execution_get(execution.id);
  assert.equal(completed.status, 'completed', JSON.stringify({ error: completed.error, path: requests[0]?.url }));
  assert.ok(completed.recipe_version_id);
  assert.equal(requests.length, 5);
  for (const { url, body } of requests) {
    assert.equal(new URL(url).pathname, '/v1/responses');
    assert.equal(body.model, 'gpt-6.2-sol');
    assert.equal(body.max_output_tokens, 4096);
    assert.equal(body.store, false);
    assert.deepEqual(body.include, ['reasoning.encrypted_content']);
    assert.ok(body.tools.every((tool) =>
      tool.type === 'function' && typeof tool.name === 'string' && tool.strict === false));
  }
  const continuation = requests[2].body.input.slice(-3);
  assert.deepEqual(continuation[0], reasoning);
  assert.equal(continuation[1].type, 'function_call');
  assert.equal(continuation[1].call_id, 'analysis_read');
  assert.equal(continuation[2].type, 'function_call_output');
  assert.equal(continuation[2].call_id, 'analysis_read');
  assert.ok(continuation[2].output);
  assert.equal(JSON.parse(continuation[2].output).text, 'Please summarize this work.');
});

test('RSI preserves bounded upstream error fields without copying model error prose', async (t) => {
  const { client, worker, context_path, api_key } = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: {
    type: 'invalid_request_error', code: 'unsupported_parameter', param: 'tools[0].parameters',
    message: `Private prompt echoed by upstream. Authorization: Bearer ${api_key}`,
  } }, { status: 400, headers: { 'x-request-id': 'req_example' } }));

  const execution = await client.execution_create({ evidence: { context_path, files: [] }, idempotency_key: 'error' });
  await worker.run_pending();
  const failed = await client.execution_get(execution.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error?.code, 'model_request_rejected');
  assert.equal(failed.error?.upstream_status, 400);
  assert.equal(failed.error?.stage, 'analyze');
  assert.deepEqual(failed.error?.upstream_error, {
    type: 'invalid_request_error', code: 'unsupported_parameter', param: 'tools[0].parameters', request_id: 'req_example',
  });
  assert.ok(!JSON.stringify(failed).includes(api_key));
  assert.ok(!JSON.stringify(failed).includes('Private prompt'));
});

test('model error details reject credentials and oversized bodies', async () => {
  const headers = new Headers({ Authorization: 'Bearer fixture-provider-credential' });
  const response = Response.json({ error: {
    code: 'fixture-provider-credential', type: 'invalid_request_error', param: 'sk-secret-token',
  } }, { status: 400 });
  assert.deepEqual(await readModelError(response, headers), { type: 'invalid_request_error' });

  const oversized = Response.json({ error: { code: 'unsupported_parameter', message: 'x'.repeat(9_000) } }, {
    status: 400, headers: { 'x-request-id': 'req_large' },
  });
  assert.deepEqual(await readModelError(oversized, headers), { request_id: 'req_large' });
});

test('invalid model replies expose only machine reasons and known finish values', async (t) => {
  const secret = 'sk-sensitive-example';
  const config = ModelConfigSchema.parse({ model: 'deepseek-flash' });
  const respond = (finish_reason: string) => Response.json({ choices: [{ finish_reason, message: secret }] });
  const cases = [
    [respond('length'), 'output_truncated', 'length'],
    [respond('content_filter'), 'content_filtered', 'content_filter'],
    [respond('stop'), 'invalid_envelope', 'stop'],
    [respond(secret), 'invalid_envelope', undefined],
    [new Response('{' + secret), 'unreadable_json', undefined],
  ] as const;
  let i = 0;
  t.mock.method(globalThis, 'fetch', async () => cases[i++][0]);
  for (const [, subreason, finish_reason] of cases) {
    await assert.rejects(requestCompletion(config, {}, [], []), (error) => {
      assert.deepEqual(failureDetails(error, 'test'), { code: 'invalid_model_output', stage: 'test',
        type: 'RSIError', subreason, ...(finish_reason && { finish_reason }) });
      return true;
    });
  }
});
