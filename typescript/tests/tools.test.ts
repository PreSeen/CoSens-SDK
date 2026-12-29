import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drive, registerTools, ToolBatchError } from '../src/tools.js';
import { MemoryError } from '../src/memory.js';
const reply = (...calls: [string, string][]) => ({status:'completed',output: calls.map(([call_id, name]) => ({type:'function_call', call_id, name, arguments:'{}'}))});
test('pure calls continue without mutating input', async () => {
 const request = {input:'hello'}; const seen: any[] = [];
 await drive(request, async r => { seen.push(r); return seen.length === 1 ? reply(['a','cosens_recipe_get']) : reply(); }, async () => ({value:1}), new Set(['cosens_recipe_get']));
 assert.equal(seen.length, 2); assert.deepEqual(seen[1].input.at(-1), {type:'function_call_output', call_id:'a', output:'{"value":1}'}); assert.deepEqual(request, {input:'hello'});
});
test('mixed batch handed back untouched and limit enforced', async () => {
 const response = reply(['a','business'], ['b','cosens_recipe_get']);
 assert.equal(await drive({input:'hello'}, async () => response, async () => { throw Error('must not execute'); }, new Set(['cosens_recipe_get'])), response);
 let counter = 0;
 await assert.rejects(drive({input:'hello'}, async () => reply([String(counter++),'cosens_recipe_get']), async () => ({}), new Set(['cosens_recipe_get'])), (e: any) => /4/.test(String(e.cause)));
 assert.throws(() => registerTools({tools:[{type:'function',name:'cosens_recipe_get'}]}, [{name:'cosens_recipe_get'}], false), /collision/);
});

test('wrapper executes registered recipe call', async () => {
 const {cosens} = await import('../src/wrapper.js');
 const oldFetch = globalThis.fetch; const oldKey = process.env.COSENS_API_KEY;
 process.env.COSENS_API_KEY = 'test-key';
 globalThis.fetch = (async (url: any) => {
   const u = String(url);
   const body = u.includes('/recipes/') ? {id:'r'} : u.endsWith('/recipes') ? [] : {};
   return new Response(JSON.stringify(body), {status:200, headers:{'Content-Type':'application/json'}});
 }) as typeof fetch;
 try {
   const calls: any[] = [];
   const native = {responses:{create: async (req: any) => { calls.push(req); return calls.length === 1 ? {status:'completed',output:[{type:'function_call',call_id:'id1',name:'cosens_recipe_get',arguments:'{"recipe_id":"r"}'}]} : {status:'completed',output:[]}; }}};
   await cosens(native, {region:'US'}).responses.create({input:'hello'});
   assert.equal(calls.length, 2); assert.equal(calls[1].input.at(-1).call_id, 'id1');
 } finally {globalThis.fetch = oldFetch; if (oldKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY = oldKey;}
});

test('write and delete use gateway contract', async () => {
 const {dispatch} = await import('../src/tools.js'); const oldFetch = globalThis.fetch; const oldKey = process.env.COSENS_API_KEY;
 process.env.COSENS_API_KEY = 'test-key'; const calls: any[] = [];
 globalThis.fetch = (async (url: any, init: any) => { calls.push([String(url), JSON.parse(init.body), new Headers(init.headers).get('X-Virtual-User-Id')]); return new Response('{}', {status:200}); }) as typeof fetch;
 try {
   const scope = {region:'US', virtualUserId:'vu', memory:true, recipes:true};
   await dispatch('cosens_memory_write', {data:'hello'}, scope);
   await dispatch('cosens_memory_delete', {uuid:'id',target_type:'episode'}, scope);
   assert.deepEqual(calls.map(x => [new URL(x[0]).pathname,x[1],x[2]]), [['/api/memory/write',{data:'hello'},'vu'],['/api/memory/delete',{uuid:'id',target_type:'episode'},'vu']]);
   await assert.rejects(dispatch('cosens_memory_delete', {uuid:'id',target_type:'bad'}, scope));
 } finally {globalThis.fetch = oldFetch; if (oldKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY = oldKey;}
});

test('chat parallel calls return results under their original IDs', async () => {
 const chat = (...pairs: [string,string][]) => ({choices:[{finish_reason:pairs.length ? 'tool_calls' : 'stop',message:{role:'assistant',content:null,tool_calls:pairs.map(([id,name]) => ({id,type:'function',function:{name,arguments:'{}'}}))}}]});
 const calls: any[] = [];
 await drive({messages:[{role:'user',content:'hi'}]}, async req => {calls.push(req); return calls.length === 1 ? chat(['a','cosens_recipe_get'],['b','cosens_memory_recall']) : chat();}, async name => ({name}), new Set(['cosens_recipe_get','cosens_memory_recall']));
 assert.deepEqual(calls[1].messages.slice(-2).map((x: any) => x.tool_call_id), ['a','b']);
});


test('preflights whole batch and rejects repeated IDs', async () => {
 const {validate} = await import('../src/tools.js'); const executed: string[] = [];
 const invalid = {status:'completed',output:[{type:'function_call',call_id:'1',name:'cosens_memory_write',arguments:'{"data":"ok"}'},{type:'function_call',call_id:'2',name:'cosens_memory_delete',arguments:'{"uuid":"id","target_type":"bad"}'}]};
 const dispatch = async (name: string) => {executed.push(name); return {};};
 await assert.rejects(drive({input:'hi'}, async () => invalid, dispatch, new Set(['cosens_memory_write','cosens_memory_delete']), validate)); assert.deepEqual(executed, []);
 await assert.rejects(drive({input:'hi'}, async () => reply(['same','cosens_recipe_get']), dispatch, new Set(['cosens_recipe_get'])), (e: any) => /across turns/.test(String(e.cause))); assert.deepEqual(executed,['cosens_recipe_get']);
});
test('unknown native calls and forced choice return to host', async () => {
 const response = {status:'completed',output:[...reply(['1','cosens_recipe_get']).output,{type:'custom_tool_call',call_id:'2'}]};
 const dispatch = async () => {throw Error('unexpected execution');};
 assert.equal(await drive({input:'hi'}, async () => response, dispatch, new Set(['cosens_recipe_get'])), response);
 const only = reply(['1','cosens_recipe_get']); assert.equal(await drive({input:'hi',tool_choice:{type:'function',name:'cosens_recipe_get'}}, async () => only, dispatch, new Set(['cosens_recipe_get'])), only);
});


test('wrapper binds credentials before model round', async () => {
 const {cosens} = await import('../src/wrapper.js'); const oldFetch = globalThis.fetch; const oldKey = process.env.COSENS_API_KEY;
 process.env.COSENS_API_KEY = 'original'; let toolAuth: string | null = null;
 globalThis.fetch = (async (url: any, init: any) => {const u = String(url); if (u.includes('/recipes/')) toolAuth = new Headers(init.headers).get('Authorization'); return new Response(JSON.stringify(u.endsWith('/recipes') ? [] : {}), {status:200});}) as typeof fetch;
 try {
  let count = 0;
  const native = {responses:{create: async () => {process.env.COSENS_API_KEY = 'changed'; return count++ === 0 ? {status:'completed',output:[{type:'function_call',call_id:'id',name:'cosens_recipe_get',arguments:'{"recipe_id":"r"}'}]} : {status:'completed',output:[]};}}};
  await cosens(native, {region:'US'}).responses.create({input:'hi'}); assert.equal(toolAuth,'Bearer original');
 } finally {globalThis.fetch = oldFetch; if (oldKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY = oldKey;}
});

test('partial batch failure exposes completed receipts', async () => {
 await assert.rejects(drive({input:'hi'}, async () => reply(['1','cosens_memory_write'],['2','cosens_memory_delete']), async name => {if (name === 'cosens_memory_delete') throw Error('failed'); return {episode_id:'saved'};}, new Set(['cosens_memory_write','cosens_memory_delete'])), (e: any) => {assert.ok(e instanceof ToolBatchError); assert.deepEqual(e.completed,[{call_id:'1',output:'{"episode_id":"saved"}'}]); return true;});
});

test('a memory write quota rejection stops the batch and exposes a safe receipt', async () => {
  const write = 'cosens_memory_write';
  const details = {kind:'graph_records', used:5000, limit:5000};
  const cause = new MemoryError('private server message', 403, 'MEMORY_QUOTA_EXCEEDED', 'private-id',
    {...details, token:'private', incoming:null, computed_at:null});
  const calls: string[] = [];
  const create = async () => reply(['first',write], ['full',write], ['later',write]);
  await assert.rejects(drive({input:'hi'}, create, async (_name, _args, _responseId, id) => {
    calls.push(id);
    if (id === 'full') throw cause;
    return {ok:true};
  }, new Set([write])), error => {
    assert.ok(error instanceof ToolBatchError);
    assert.equal(error.cause, cause);
    assert.deepEqual(error.completed, [{call_id:'first', output:'{"ok":true}'}]);
    assert.equal(error.unknownCallId, undefined);
    const message = 'Memory quota exceeded (5000/5000 graph records). Free up space or increase your quota before trying again.';
    assert.equal(error.message, message);
    assert.deepEqual(JSON.parse(JSON.stringify(error.rejected)), {
      call_id:'full', status:403, code:'MEMORY_QUOTA_EXCEEDED', retryable:false, message, details,
    });
    return true;
  });
  assert.deepEqual(calls, ['first','full']);
});

test('invalid quota details never hide the rejection or leak into the receipt', async () => {
  const write = 'cosens_memory_write';
  const code = 'MEMORY_QUOTA_EXCEEDED';
  const counts = {kind:'graph_records', used:5000, limit:5000};
  for (const details of [undefined, {...counts, kind:'file_bytes'}, {...counts, used:'private'},
    {...counts, used:true}, {...counts, limit:-1}, {...counts, used:2 ** 53}, {...counts, limit:1.5}]) {
    const cause = new MemoryError('private', 403, code, undefined, details);
    await assert.rejects(drive({input:'hi'}, async () => reply(['full',write]),
      async () => { throw cause; }, new Set([write])), error => {
      assert.ok(error instanceof ToolBatchError);
      assert.deepEqual(error.completed, []);
      assert.equal(error.unknownCallId, undefined);
      assert.deepEqual(error.rejected, {call_id:'full', status:403, code, retryable:false,
        message:'Memory quota exceeded. Free up space or increase your quota before trying again.'});
      return true;
    });
  }
});

test('only an explicit write quota rejection clears the unknown call ID', async () => {
  const write = 'cosens_memory_write';
  const code = 'MEMORY_QUOTA_EXCEEDED';
  for (const [name, cause] of [
    [write, new MemoryError('full', 403, 'PERMISSION_DENIED')],
    [write, new MemoryError('full', 503, code)],
    [write, new MemoryError('timeout', undefined, 'timeout')],
    [write, Object.assign(new Error('full'), {status:403, code})],
    ['cosens_document_upload', new MemoryError('full', 403, code)],
  ] as const) {
    await assert.rejects(drive({input:'hi'}, async () => reply(['one',name]),
      async () => { throw cause; }, new Set([name])), error => {
      assert.ok(error instanceof ToolBatchError);
      assert.equal(error.cause, cause);
      assert.equal(error.unknownCallId, 'one');
      assert.equal(error.rejected, undefined);
      return true;
    });
  }
});

test('later failures retain receipts and timeout outcome is unknown', async () => {
 for (const mode of ['create','duplicate','limit','serialize']) {
  let count = 0;
  const create = async () => {count++; if (mode === 'create' && count === 2) throw Error('model failed'); return reply([mode === 'duplicate' ? 'same' : String(count),'cosens_recipe_get']);};
  const dispatch = async () => mode === 'serialize' ? 1n : {ok:true};
  await assert.rejects(drive({input:'hi'}, create, dispatch, new Set(['cosens_recipe_get'])), (e: any) => {assert.ok(e instanceof ToolBatchError); assert.equal(e.completed[0].call_id,mode === 'duplicate' ? 'same' : '1'); if (mode === 'serialize') assert.equal(e.completed[0].result,1n); assert.equal(e.unknownCallId,undefined); return true;});
 }
 let calls = 0;
 await assert.rejects(drive({input:'hi'}, async () => reply(['timeout','cosens_memory_write']), async () => {calls++; throw Error('timeout');}, new Set(['cosens_memory_write'])), (e: any) => {assert.ok(e instanceof ToolBatchError); assert.deepEqual(e.completed,[]); assert.equal(e.unknownCallId,'timeout'); return true;});
 assert.equal(calls,1);
});
test('later mixed handoff exposes response, history and receipts', async () => {
 const {ToolHandoff} = await import('../src/tools.js'); let count = 0; const mixed = reply(['b','business'],['c','cosens_recipe_get']);
 await assert.rejects(drive({input:'hi'}, async () => count++ ? mixed : reply(['a','cosens_recipe_get']), async () => ({ok:true}), new Set(['cosens_recipe_get'])), (e: any) => {assert.ok(e instanceof ToolHandoff); assert.equal(e.response,mixed); assert.equal(e.request.input.at(-1).call_id,'a'); assert.equal(e.completed[0].call_id,'a'); return true;});
});
test('incomplete model calls never execute', async () => {
 const response = {...reply(['a','cosens_recipe_get']),status:'incomplete'};
 assert.equal(await drive({input:'hi'}, async () => response, async () => {throw Error('unexpected');}, new Set(['cosens_recipe_get'])), response);
});

test('aborted call retains unknown outcome and is not retried', async () => {
 const {ToolCancelled} = await import('../src/index.js'); let calls = 0;
 await assert.rejects(drive({input:'hi'}, async () => reply(['id','cosens_memory_write']), async () => {calls++; throw new DOMException('cancelled','AbortError');}, new Set(['cosens_memory_write'])), (e: any) => {assert.ok(e instanceof ToolCancelled); assert.equal(e.name,'AbortError'); assert.equal(e.unknownCallId,'id'); assert.equal(e.cause.name,'AbortError'); return true;});
 assert.equal(calls,1);
});

test('incomplete final response after tool is handed off with receipts', async () => {
 const {ToolHandoff} = await import('../src/index.js'); let count = 0; const incomplete = {status:'incomplete', output:[]};
 await assert.rejects(drive({input:'hi'}, async () => count++ ? incomplete : reply(['id','cosens_recipe_get']), async () => ({ok:true}), new Set(['cosens_recipe_get'])), (e: any) => {assert.ok(e instanceof ToolHandoff); assert.equal(e.response,incomplete); assert.equal(e.request.input.at(-1).call_id,'id'); assert.equal(e.completed[0].call_id,'id'); return true;});
});

test('caller abort reaches real fetch and prevents following write batch call', async () => {
 const {createServer} = await import('node:http');
 const {once} = await import('node:events');
 const {cosens} = await import('../src/wrapper.js');
 const {ToolCancelled} = await import('../src/index.js');
 const oldFetch = globalThis.fetch, oldKey = process.env.COSENS_API_KEY;
 const controller = new AbortController(); const paths: string[] = [];
 const server = createServer((req, res) => {
   paths.push(req.url!);
   if (req.url === '/api/memory/write') { req.on('data', () => {}); req.on('end', () => controller.abort()); return; }
   res.writeHead(200, {'Content-Type':'application/json'}); res.end('{}');
 });
 server.listen(0,'127.0.0.1'); await once(server,'listening');
 const address = server.address(); if (!address || typeof address === 'string') throw Error('no address');
 const base = `http://127.0.0.1:${address.port}`;
 process.env.COSENS_API_KEY = 'test-key';
 globalThis.fetch = ((url: any, init: any) => {
   const path = new URL(String(url)).pathname;
   if (path === '/api/memory/write' || path === '/api/memory/delete') return oldFetch(base + path, init);
   return Promise.resolve(new Response(path.endsWith('/recipes') ? '[]' : '{}', {status:200}));
 }) as typeof fetch;
 try {
   const native = {responses:{create: async () => ({status:'completed',output:[{type:'function_call',call_id:'w',name:'cosens_memory_write',arguments:'{"data":"hi"}'},{type:'function_call',call_id:'d',name:'cosens_memory_write',arguments:'{"data":"second"}'}]})}};
   await assert.rejects((cosens(native,{region:'US'}).responses.create as any)({input:'hi'}, {signal:controller.signal}), (e: any) => {assert.ok(e instanceof ToolCancelled); assert.equal(e.unknownCallId,'w'); return true;});
   assert.deepEqual(paths, ['/api/memory/write']);
 } finally {
   globalThis.fetch = oldFetch; if (oldKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY = oldKey;
   server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
 }
});

test('abort between calls preserves completed receipt and skips the next operation', async () => {
 const {ToolCancelled} = await import('../src/index.js'); const controller = new AbortController(); const calls: string[] = [];
 await assert.rejects(drive({input:'hi'}, async () => reply(['w','cosens_memory_write'],['d','cosens_memory_delete']), async name => {calls.push(name); controller.abort(); return {stored:true};}, new Set(['cosens_memory_write','cosens_memory_delete']), undefined, controller.signal), (e: any) => {assert.ok(e instanceof ToolCancelled); assert.equal(e.completed[0].call_id,'w'); assert.equal(e.unknownCallId,undefined); return true;});
 assert.deepEqual(calls,['cosens_memory_write']);
});

test('pre-aborted first native promise is observed without a second model call', async () => {
 const controller = new AbortController(); controller.abort(); let calls = 0;
 const rejected = new Promise((_resolve, reject) => setImmediate(() => reject(Error('native aborted'))));
 await assert.rejects(drive({input:'hi'}, () => {calls++; return rejected;}, async () => {throw Error('must not execute');}, new Set(['cosens_recipe_get']), undefined, controller.signal), (e: any) => e.name === 'AbortError');
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(calls,1);
});


test('document tool requires an authorized opaque reference', async (t) => {
  const {definitions, dispatch, validate} = await import('../src/tools.js');
  const {mkdtempSync, writeFileSync, rmSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'cosens-agent-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const path = join(dir, 'report.txt'); writeFileSync(path, 'content');
  const requests: Array<[string,string|null,string|null]> = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const headers = new Headers(init?.headers); requests.push([String(url), headers.get('authorization'), headers.get('x-virtual-user-id')]);
    return String(url).endsWith('/api/v1/files') ? Response.json({data:{file_id:'file-1'}}, {status:201}) : Response.json({batch_id:'b', authorization:'key-a', files:[{file_id:'file-key-a',status:'created',recall_ready:false,filename:path,metadata:{token:'key-a'}}],rejected:[{error:{code:'code-key-a',message:path,details:{token:'key-a'}}}]});
  });
  const scope = {region:'US', virtualUserId:'vu-a', memory:true, recipes:false, resolveDocument: async (ref:string) => ref === 'ref-1' ? path : undefined, fileBaseUrl:'https://us-files.example'};
  const result = await dispatch('cosens_document_upload', {file_ref:'ref-1'}, scope, 'key-a');
  assert.deepEqual(result, {batch_id:'b',files:[{file_id:'file-[redacted]',status:'created',recall_ready:false}],rejected:[{error:{code:'code-[redacted]'}}]});
  assert(!JSON.stringify(result).includes(path)); assert(!JSON.stringify(result).includes('key-a'));
  const controller = new AbortController();
  let finish!: (value:string) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => {started = resolve;});
  const pending = {...scope, resolveDocument: () => new Promise<string>(resolve => {finish = resolve; started();})};
  const pendingCall = dispatch('cosens_document_upload', {file_ref:'ref-1'}, pending, 'key-a', controller.signal);
  await ready; controller.abort();
  await assert.rejects(pendingCall, {name:'AbortError'});
  finish(path); await Promise.resolve();
  assert.equal(requests.length, 2);
  const aborting = {...scope, resolveDocument: async () => { throw new DOMException('cancelled', 'AbortError'); }};
  await assert.rejects(dispatch('cosens_document_upload', {file_ref:'ref-1'}, aborting, 'key-a'), {name:'AbortError'});
  assert.deepEqual(requests, [['https://us-files.example/api/v1/files','Bearer key-a','vu-a'],['https://rsi.cosens.ai/api/memory/document/upload','Bearer key-a','vu-a']]);
  const cn = {...scope, region:'CN', virtualUserId:'vu-b', fileBaseUrl:'https://cn-files.example'};
  await dispatch('cosens_document_upload', {file_ref:'ref-1'}, cn, 'key-b');
  const {regionBaseUrl} = await import('../src/rsi/cloud.js');
  assert.deepEqual(requests.slice(2), [['https://cn-files.example/api/v1/files','Bearer key-b','vu-b'],[regionBaseUrl.parse('CN') + '/api/memory/document/upload','Bearer key-b','vu-b']]);
  await assert.rejects(dispatch('cosens_document_upload', {file_ref:'/etc/passwd'}, scope, 'key-a'), /not authorized/);
  assert.throws(() => validate('cosens_document_upload', {path:'/etc/passwd'}));
  const failing = {...scope, resolveDocument: async () => { throw new Error('/secret key-a'); }};
  await assert.rejects(dispatch('cosens_document_upload', {file_ref:'ref-1'}, failing, 'key-a'), {message:'document reference could not be resolved'});
  assert.equal(definitions(true,false).some(x => x.name === 'cosens_document_upload'), false);
  assert.equal(definitions(true,false,false,true).some(x => x.name === 'cosens_document_upload'), true);
  assert.equal(definitions(false,false,false,true).some(x => x.name === 'cosens_document_upload'), false);
});


test('mixed handoff rejects an ID already executed', async () => {
 let count=0;
 await assert.rejects(drive({input:'hello'}, async () => ++count===1 ? reply(['same','cosens_recipe_get']) : reply(['same','cosens_recipe_get'],['host','host_tool']), async () => ({ok:true}), new Set(['cosens_recipe_get'])), (e:any) => {
   assert.equal(e.completed[0].call_id,'same'); assert.equal(e.cause.message,'duplicate tool call ID across turns'); return true;
 });
});

test('hidden drafts are not replayed as delivered', async () => {
  const names = ['cosens_recipe_get', 'cosens_recall_feedback'];
  const drafts = names.map(name => ({role:'assistant', content:'Hidden report',
    tool_calls:[{id:name, type:'function', function:{name, arguments:'{}'}}]}));
  const final = {choices:[{message:{role:'assistant',content:'Final report'},finish_reason:'stop'}]};
  const seen: any[] = [];
  const result = await drive({messages:[{role:'user',content:'Report'}]}, async req => {
    seen.push(req);
    return seen.length <= drafts.length
      ? {choices:[{message:drafts[seen.length-1],finish_reason:'tool_calls'}]} : final;
  }, async () => ({version:1}), new Set(names));
  assert.equal(result, final);
  const history = seen.at(-1).messages;
  drafts.forEach((draft, i) => {
    assert.deepEqual(history[2*i+1], {...draft,content:null});
    assert.equal(history[2*i+2].tool_call_id, names[i]);
    assert.equal(draft.content, 'Hidden report');
  });
});
