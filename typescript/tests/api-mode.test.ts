import assert from 'node:assert/strict';
import test from 'node:test';
import { requestCompletion } from '../src/rsi/chat-completions.js';
import { ModelConfigSchema, parseStoredLocalConfig } from '../src/rsi/models.js';
import { ModelStatusError } from '../src/rsi/model-error.js';

const openai = 'https://api.openai.com/v1';
const custom = 'https://models.example/v1';
const chat = { choices: [{ message: { role: 'assistant', content: 'ok' } }] };
const responses = { status: 'completed', output: [
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
] };

test('GPT 6.2+ defaults to Responses, with explicit settings and full paths taking priority', async t => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    urls.push(String(url));
    const payload = JSON.parse(String(init.body));
    return Response.json(payload.input ? responses : chat);
  });
  for (const [model, base_url, api_mode, expected] of [
    ['gpt-6.3-astra', openai, undefined, openai + '/responses'],
    ['gpt-6.2', openai, undefined, openai + '/responses'],
    ['org/openai:GPT-6.2-Astra-2026-12-31', custom, undefined, custom + '/responses'],
    ['gpt-6.10-next', custom, undefined, custom + '/responses'],
    ['gpt-7', custom, undefined, custom + '/responses'],
    ['gpt-10.0-test', custom, undefined, custom + '/responses'],
    ['gpt-6.1-sol', custom, undefined, custom + '/chat/completions'],
    ['gpt-5.20-test', custom, undefined, custom + '/chat/completions'],
    ['other-gpt-6.3', custom, undefined, custom + '/chat/completions'],
    ['gpt-6.3-astra', custom, 'chat_completions', custom + '/chat/completions'],
    ['gpt-7', custom + '/chat/completions', undefined, custom + '/chat/completions'],
    ['alias', 'https://api.openai.com/', 'responses', openai + '/responses'],
    ['gpt-6.2-sol', custom, undefined, custom + '/responses'],
    ['gpt-6.3-astra', custom, 'responses', custom + '/responses'],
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

test('rejects auto for new requests and reads unresolved preview tasks', () => {
  const model = { model: 'test', api_mode: 'auto' };
  assert.throws(() => ModelConfigSchema.parse(model));
  assert.equal(parseStoredLocalConfig({ model }).model.api_mode, undefined);
});

test('never tries the other endpoint on errors, even an explicit protocol refusal', async t => {
  const urls: string[] = [];
  let status = 400;
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(String(url));
    return Response.json({ error: { code: 'unsupported_endpoint' } }, { status });
  });
  for (const api_mode of [undefined, 'responses', 'chat_completions']) {
    const config = ModelConfigSchema.parse({ model: 'gpt-6.3-astra', base_url: custom, api_mode });
    for (status of [400, 401, 403, 404, 405, 422, 429, 500, 503]) {
      await assert.rejects(requestCompletion(config, {}, [], []), ModelStatusError);
      assert.deepEqual(urls.splice(0), [custom + (api_mode === 'chat_completions' ? '/chat/completions' : '/responses')]);
    }
  }
});
