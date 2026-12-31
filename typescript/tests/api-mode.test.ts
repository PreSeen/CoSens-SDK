import assert from 'node:assert/strict';
import test from 'node:test';
import { requestCompletion } from '../src/rsi/chat-completions.js';
import { ModelConfigSchema } from '../src/rsi/models.js';
import { ModelStatusError } from '../src/rsi/model-error.js';

const openai = 'https://api.openai.com/v1';
const custom = 'https://models.example/v1';
const chat = { choices: [{ message: { role: 'assistant', content: 'ok' } }] };
const responses = { status: 'completed', output: [
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
] };

test('selects the model endpoint by protocol and origin, never by model name', async t => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    urls.push(String(url));
    const payload = JSON.parse(String(init.body));
    return Response.json(payload.input ? responses : chat);
  });
  for (const [model, base_url, api_mode, expected] of [
    ['gpt-6.3-astra', openai, undefined, openai + '/responses'],
    ['alias', 'https://api.openai.com/', 'auto', openai + '/responses'],
    ['gpt-6.2-sol', custom, undefined, custom + '/chat/completions'],
    ['alias', custom, 'responses', custom + '/responses'],
    ['alias', openai, 'chat_completions', openai + '/chat/completions'],
    ['alias', custom + '/responses/', undefined, custom + '/responses'],
    ['alias', openai + '/chat/completions/', undefined, openai + '/chat/completions'],
    ['alias', 'https://api.openai.com.example/v1', undefined, 'https://api.openai.com.example/v1/chat/completions'],
  ]) {
    const config = ModelConfigSchema.parse({ model, base_url, api_mode });
    assert.equal((await requestCompletion(config, {}, [], [])).content, 'ok');
    assert.equal(urls.pop(), expected);
  }
  assert.throws(() => ModelConfigSchema.parse({ model: 'x', base_url: custom + '/responses', api_mode: 'chat_completions' }));
  assert.throws(() => ModelConfigSchema.parse({ model: 'x', api_mode: 'typo' }));
});

test('a protocol refusal permits only one switch on the first auto request', async t => {
  const urls: string[] = [];
  let status = 400, error = { code: 'unsupported_parameter', param: 'tools' };
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(String(url));
    return Response.json({ error }, { status });
  });
  const config = ModelConfigSchema.parse({ model: 'test', base_url: custom });
  await assert.rejects(requestCompletion(config, {}, [], []), ModelStatusError);
  assert.deepEqual(urls.splice(0), [custom + '/chat/completions', custom + '/responses']);
  for (const entry of [
    { ...config, api_mode: 'responses' as const },
    { ...config, base_url: custom + '/chat/completions' },
  ]) {
    await assert.rejects(requestCompletion(entry, {}, [], []), ModelStatusError);
    assert.equal(urls.splice(0).length, 1);
  }
  await assert.rejects(requestCompletion(config, {}, [{ role: 'assistant', content: 'prior' }], []));
  assert.equal(urls.splice(0).length, 1);
  for (status of [401, 403, 429, 500, 503, 400]) {
    if (status === 400) error = { code: 'unsupported_parameter', param: 'reasoning_effort' };
    await assert.rejects(requestCompletion(config, {}, [], []), ModelStatusError);
    assert.equal(urls.splice(0).length, 1);
  }
});
