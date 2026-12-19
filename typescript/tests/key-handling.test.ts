import { CloudClient } from '../src/rsi/cloud.js';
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

test('environment and shared bearer headers use the same key checks', async t => {
  const old = process.env.COSENS_API_KEY;
  t.after(() => {
    if (old === undefined) delete process.env.COSENS_API_KEY;
    else process.env.COSENS_API_KEY = old;
  });
  const seen: Headers[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    seen.push(new Headers(options.headers));
    return Response.json({error:{message:'denied'}}, {status:401});
  });
  process.env.COSENS_API_KEY = 'Bearer ' + key;
  assert.throws(() => new CloudClient({region:'US'}), /COSENS_API_KEY/);
  await assert.rejects(getMemory(), /COSENS_API_KEY/);
  process.env.COSENS_API_KEY = ' ' + key + '\r\n';
  assert.throws(() => new CloudClient({region:'US', api_key:''}), /COSENS_API_KEY/);
  assert.throws(() => new CloudClient({region:'CN'}, new Headers({'X-Auth-Type':'api_key', Authorization:'Bearer a b'})), /COSENS_API_KEY/);
  assert.equal(seen.length, 0);
  await assert.rejects(new CloudClient({region:'US'}).recipe_list(), /denied/);
  await assert.rejects(getMemory(), /denied/);
  await assert.rejects(new CloudClient({region:'CN'}, new Headers({'X-Auth-Type':'api_key', Authorization:'Bearer   '+key})).recipe_list(), /denied/);
  assert.equal(seen.length, 3);
  for (const h of seen) assert.equal(h.get('authorization'), 'Bearer ' + key);
});

test('recipe tool detaches transport failures and malformed responses', async t => {
  const {dispatch} = await import('../src/tools.js');
  let malformed = false;
  t.mock.method(globalThis, 'fetch', async (_url:string, options: RequestInit) => {
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer '+key);
    if (malformed) return new Response(key);
    throw new Error(key);
  });
  const run = () => dispatch('cosens_recipe_get', {recipe_id:'example'},
    {region:'US', memory:false, recipes:true}, ' '+key);
  await assert.rejects(run(), /could not be reached/);
  malformed = true;
  await assert.rejects(run(), /invalid JSON/);
});

test('custom authorization is preserved and redacted', async t => {
  for (const scheme of ['Token', 'Basic', 'Bearer']) {
    const authorization = scheme + ' ' + key;
    const mock = t.mock.method(globalThis, 'fetch', async (_url:string, options:RequestInit) => {
      assert.equal(new Headers(options.headers).get('authorization'), authorization);
      return Response.json({error:{message:'denied '+key}}, {status:403});
    });
    const client = new CloudClient({region:'CN'}, new Headers({authorization}));
    await assert.rejects(client.recipe_list(), /denied \[REDACTED\]/);
    mock.mock.restore();
  }
});

for (const status of [200, 404]) {
  test('Recipe body cancellation preserves AbortError without exposing the reason: '+status, async t => {
    const {dispatch} = await import('../src/tools.js');
    const controller = new AbortController();
    t.mock.method(globalThis, 'fetch', async () => {
      const response = new Response('{}', {status});
      response.json = async () => {
        controller.abort(new Error(key));
        throw new Error(key);
      };
      return response;
    });
    await assert.rejects(dispatch('cosens_recipe_get', {recipe_id:'example'},
      {region:'US', memory:false, recipes:true}, key, controller.signal), (error:Error) =>
        error.name === 'AbortError' && !inspect(error).includes(key));
  });
}

test('timeout before headers maps to tool cancellation without the original error', async t => {
  const {serviceFetch} = await import('../src/credentials.js');
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async () => {
    controller.abort(new DOMException(key, 'TimeoutError'));
    throw new Error(key);
  });
  await assert.rejects(serviceFetch('https://test.invalid', {signal:controller.signal}), (error:Error) =>
    error.name === 'AbortError' && !inspect(error).includes(key));
});

test('a timeout reading the body is cancellation even for optional JSON', async () => {
  const {serviceJson} = await import('../src/credentials.js');
  const response = new Response(key);
  const signal = AbortSignal.abort(new DOMException(key, 'TimeoutError'));
  await assert.rejects(serviceJson(response, signal, {allowInvalid:true}), (error:Error) =>
    error.name === 'AbortError' && !inspect(error).includes(key));
});
