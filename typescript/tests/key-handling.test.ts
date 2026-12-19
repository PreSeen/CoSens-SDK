import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';
import { getMemory } from '../src/memory.js';
import { RSIClient } from '../src/rsi/index.js';

const key = 'synthetic-client-test';
const baseUrl = 'https://memory.example/api/memory';

test('invalid keys are rejected before fetch', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  for (const invalid of ['', '  ', key + '\ninjected', key + '\x00', 'Bearer ' + key, key + '😀']) {
    assert.throws(() => new RSIClient({mode:'cloud', region:'CN', api_key:invalid}), /COSENS_API_KEY/);
    await assert.rejects(getMemory({baseUrl, apiKey:invalid}), /COSENS_API_KEY/);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

for (const status of [401, 403, 422, 'timeout', 'connection']) {
  test('redact gateway errors and send clean headers: ' + status, async t => {
    const seen: Headers[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
      seen.push(new Headers(options.headers));
      if (typeof status === 'string') throw new Error(key, {cause: new Error(key)});
      const error = {code: status === 422 ? 'invalid_request' : key, message:'denied '+key,
        issues:[{[key]:key}], details:{[key]:key}};
      return Response.json({error}, {status, headers:{'x-request-id':key}});
    });
    const apiKey = ' ' + key + '\r\n';
    const client = new RSIClient({mode:'cloud', region:'US', api_key:apiKey});
    for (const call of [() => client.recipe_list(), () => getMemory({baseUrl, apiKey})]) {
      await assert.rejects(call(), (e: Error) => {
        assert.ok(!inspect(e, {showHidden:true, depth:null}).includes(key));
        if (typeof status === 'number') assert.match(e.message, /\[REDACTED\]/);
        return true;
      });
    }
    assert.equal(seen.length, 2);
    for (const headers of seen) {
      assert.equal(headers.get('authorization'), 'Bearer ' + key);
      assert.match(headers.get('user-agent')!, /^cosens-typescript\//);
    }
  });
}
