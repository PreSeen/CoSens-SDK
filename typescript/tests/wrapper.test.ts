import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { cosens, COSENS_SCOPE, type Scope } from '../src/wrapper.js';

test('delegates calls and attributes with independent scopes', async () => {
  const result = { async *[Symbol.asyncIterator]() { yield 'stream'; } };
  const calls: unknown[] = [];
  const endpoint = { other: 'endpoint', create(...args: unknown[]) { calls.push(args); return result; } };
  const native = { responses: endpoint, chat: { completions: endpoint }, other: 'client' };
  const wrapped = cosens(native, { region: 'US', virtualUserId: 'one' });
  const other = cosens(native, { region: 'CN', virtualUserId: 'two' });
  const scope = (wrapped as any)[COSENS_SCOPE] as Scope;
  const turns: unknown[] = [];
  scope.execute = (create, args, turn) => { turns.push(turn); return create(...args); };
  const request = { input: [{ role: 'user', content: 'hi' }], stream: true };
  assert.equal(wrapped.responses.create(request), result);
  assert.deepEqual(calls, [[request]]);
  assert.deepEqual(turns, [{ text: 'hi', continuation: false }]);
  assert.equal(wrapped.other, 'client');
  assert.equal(wrapped.responses.other, 'endpoint');
  assert.notEqual(scope, (other as any)[COSENS_SCOPE]);
  assert.equal(other.chat.completions.create({ messages: [{ role: 'tool', content: 'ok' }] }), result);
  assert.equal(turns.length, 1);
  assert.deepEqual(await Array.fromAsync(result), ['stream']);
});

test('validates region and rejects duplicate wraps', () => {
  const old = process.env.COSENS_REGION;
  try {
    delete process.env.COSENS_REGION;
    assert.throws(() => cosens({}));
    assert.throws(() => cosens({}, { region: 'bad' as any }));
    process.env.COSENS_REGION = 'CN-dev';
    const wrapped = cosens({});
    assert.equal((wrapped as any)[COSENS_SCOPE].region, 'CN-dev');
    assert.throws(() => cosens(wrapped, { region: 'US-dev' }));
  } finally {
    if (old === undefined) delete process.env.COSENS_REGION; else process.env.COSENS_REGION = old;
  }
});

test('preserves response promise methods and intercepts native stream helpers', async () => {
  const promise = Object.assign(Promise.resolve('data'), {
    withResponse: async () => ({ data: 'data', response: 'raw' }),
    asResponse: async () => 'raw',
  });
  const stream = { async *[Symbol.asyncIterator]() { yield 'event'; } };
  const endpoint = { create: () => promise, stream: () => stream };
  const wrapped = cosens({ responses: endpoint, chat: { completions: endpoint } }, { region: 'US' });
  const scope = (wrapped as any)[COSENS_SCOPE] as Scope;
  const turns: unknown[] = [];
  scope.execute = (create, args, turn) => { turns.push(turn); return create(...args); };
  const p = wrapped.responses.create({ input: 'question' } as never);
  assert.equal(p, promise);
  assert.deepEqual(await p.withResponse(), { data: 'data', response: 'raw' });
  assert.equal(await p.asResponse(), 'raw');
  assert.deepEqual(await Array.fromAsync(wrapped.chat.completions.stream({ messages: [{ role: 'user', content: 'stream' }] } as never)), ['event']);
  assert.deepEqual(turns, [{ text: 'question', continuation: false }, { text: 'stream', continuation: false }]);
});

test('withOptions preserves the scope on cloned clients', () => {
  const endpoint = { create: (_request: unknown) => 'native' };
  const native = { responses: endpoint, withOptions(_options: object) { return { ...this }; } };
  const wrapped = cosens(native, { region: 'US' });
  const scope = (wrapped as any)[COSENS_SCOPE] as Scope;
  const turns: unknown[] = [];
  scope.execute = (create, args, turn) => { turns.push(turn.text); return create(...args); };
  const clone = wrapped.withOptions({ timeout: 1 });
  assert.notEqual((clone as any)[COSENS_SCOPE], scope);
  (clone as any)[COSENS_SCOPE].memory = false;
  assert.equal(scope.memory, true);
  assert.equal(clone.responses.create({ input: 'copy' }), 'native');
  assert.deepEqual(turns, ['copy']);
});

test('forwards the native request options argument unchanged', () => {
  const argsSeen: unknown[][] = [];
  const endpoint = { create: (...args: unknown[]) => { argsSeen.push(args); return 'result'; } };
  const wrapped = cosens({ responses: endpoint }, { region: 'CN', learning: false });
  const request = { input: 'hello' };
  const options = { timeout: 123, headers: { 'x-test': 'value' } };
  assert.equal(wrapped.responses.create(request, options), 'result');
  assert.equal(argsSeen[0][0], request);
  assert.equal(argsSeen[0][1], options);
});

test('native helper fallback remains native without a receipt property', () => {
  const runner = { on() {} };
  const native = { responses: { stream: () => runner } };
  const client = cosens(native, {region:'US'});
  const result = client.responses.stream();
  assert.equal(result,runner);
  assert.equal((result as typeof result & import('../src/wrapper.js').CoSensStreamRunner).cosens?.error,undefined);
  assert.match(((client as any)[COSENS_SCOPE] as Scope).lastDiagnostic!, /isolated client/);
});
