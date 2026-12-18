import {test} from 'node:test';
import assert from 'node:assert/strict';
import {access, readFile} from 'node:fs/promises';
import {submit} from '../src/learning.js';

const evidence = {task_summary:'task', input_text:'input', artifact:'delivery'};
test('denial stops submission', async () => {
  await assert.rejects(submit(evidence, 'scope', 'response', 'call', {execution_create: () => {throw Error('submitted');}}, () => false), /denied/);
});
test('retry key is stable and temporary files are removed', async () => {
  const calls: any[] = [];
  const client = {execution_create: async (req: any) => {
    assert.equal(await readFile(req.evidence.context_path, 'utf8'), 'task');
    assert.equal(await readFile(req.evidence.files[0].path, 'utf8'), 'delivery');
    calls.push(req); return {id:'e1'};
  }};
  await submit(evidence, 'scope', 'response', 'call', client, () => true);
  await submit(evidence, 'scope', 'response', 'call', client, () => true);
  assert.equal(calls[0].idempotency_key, calls[1].idempotency_key);
  await assert.rejects(access(calls[0].evidence.context_path));
});
test('unknown paths cannot be submitted', async () => {
  await assert.rejects(submit({...evidence, path:'/etc/passwd'}, 'scope', 'response', 'call', {} as any), /invalid/);
});

test('raw response modes do not issue request until chosen, or invite learning', async () => {
  const {cosens} = await import('../src/wrapper.js');
  const savedKey = process.env.COSENS_API_KEY; process.env.COSENS_API_KEY = 'test-key';
  try {
    for (const method of ['withResponse','asResponse'] as const) {
      const requests: any[] = []; let read = false;
      const native = {responses:{create: (req: any) => {
        requests.push(req);
        const result = {status:'completed',output:[]};
        return {then: (resolve: any) => {read = true; return Promise.resolve(result).then(resolve);}, withResponse: async () => ({data:result,response:{}}), asResponse: async () => ({ok:true})};
      }}};
      const wrapper: any = cosens(native, {region:'US', memory:false, recipes:false, learning:true,beforeLearn:() => true});
      const promise = wrapper.responses.create({input:'hello'});
      assert.equal(requests.length, 0);
      await promise[method]();
      assert.equal(requests.length, 1); assert.equal(read, false);
      assert.equal(requests[0].tools, undefined);
      assert.equal(requests[0].instructions, undefined);
    }
  } finally {if (savedKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY = savedKey;}
});

test('learning-only wrapper drives create with real IDs', async () => {
  const {cosens} = await import('../src/wrapper.js');
  const savedKey = process.env.COSENS_API_KEY; process.env.COSENS_API_KEY = 'test-key';
  const oldFetch = globalThis.fetch;
  const bodies: any[] = [];
  globalThis.fetch = async (url: any, init: any) => {bodies.push({url:String(url),body:JSON.parse(init.body)}); return new Response(JSON.stringify({id:'execution-1',status:'queued'}), {status:200,headers:{'content-type':'application/json'}});};
  try {
    const requests: any[] = [];
    const native = {responses:{create: async (req: any) => {
      requests.push(req);
      return requests.length === 1 ? {id:'resp-1',status:'completed',output:[{type:'function_call',call_id:'call-1',name:'cosens_execution_create',arguments:JSON.stringify(evidence)}]} : {id:'resp-2',status:'completed',output:[]};
    }}};
    const wrapper: any = cosens(native, {region:'US', memory:false, recipes:false, learning:true,beforeLearn:() => true});
    await wrapper.responses.create({input:'learn this'});
    assert.equal(requests.length,2); assert.ok(requests[0].tools.some((x: any) => x.name === 'cosens_execution_create'));
    assert.equal(bodies.length,1); assert.match(bodies[0].url, /\/api\/rsi\/executions$/);
    assert.equal(bodies[0].body.context.content,'task');
    assert.ok(bodies[0].body.files.some((f: any) => f.role === 'artifact' && f.content === 'delivery'));
    assert.ok(bodies[0].body.idempotency_key);
  } finally {globalThis.fetch = oldFetch; if (savedKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY = savedKey;}
});

test('unread recipe is rejected', async () => {
  await assert.rejects(submit({...evidence, recipe_id:'fake'}, 'scope','response','call', {} as any), /recipe must be read/);
});

for (const mode of ['valid','expired','identity_changed','clone_denied','revoked','during_approval']) test(`recipe chain spans multiple turns with fixed expiry and identity (${mode})`, async () => {
  const {cosens} = await import('../src/wrapper.js');
  const savedKey = process.env.COSENS_API_KEY; process.env.COSENS_API_KEY = 'test-key';
  const oldFetch = globalThis.fetch; const originalNow = Date.now; let now = 1_000_000; Date.now = () => now; const submissions: any[] = [];
  let deny = false, freshRead = false;
  globalThis.fetch = async (url: any, init: any) => {
    const u = String(url);
    if (u.endsWith('/api/rsi/recipes')) return deny ? Response.json({}, {status:403}) : Response.json([]);
    if (u.includes('/api/rsi/recipes/r1?')) return Response.json({id:'r1', active_version_id:'v1', selected_version:{id:'v1', content:{name:'Recipe', description:'Use it', instructions:freshRead ? 'Fresh read' : 'Do work'}}});
    if (u.endsWith('/api/rsi/executions')) {submissions.push(JSON.parse(init.body)); return Response.json({id:'e1',status:'queued'});}
    throw Error('unexpected '+u);
  };
  try {
    let count = 0;
    const native = {withOptions: () => ({responses:{create:async () => ({id:'clone',output:[]})}}), responses:{create: async (_req: any) => {
      count++;
      if (count === 1) return {id:'r1-call',status:'completed',output:[{type:'function_call',call_id:'read-call',name:'cosens_recipe_get',arguments:'{"recipe_id":"r1"}'}]};
      if (count === 2) return {id:'invitation',status:'completed',output:[]};
      if (count === 3) return {id:'scope-question',status:'completed',output:[]};
      if (count === 4) return {id:'scope-answer',status:'completed',output:[]};
      if (count === 5) return {id:'r2-call',status:'completed',output:[{type:'function_call',call_id:'learn-call',name:'cosens_execution_create',arguments:JSON.stringify({...evidence,recipe_id:'r1'})}]};
      if (count === 6) return {id:'reread',status:'completed',output:[{type:'function_call',call_id:'read2',name:'cosens_recipe_get',arguments:'{"recipe_id":"r1"}'}]};
      if (count === 7) return {id:'ready2',status:'completed',output:[]};
      if (count === 8) return {id:'new-call',status:'completed',output:[{type:'function_call',call_id:'learn2',name:'cosens_execution_create',arguments:JSON.stringify({...evidence,recipe_id:'r1'})}]};
      return {id:'done',status:'completed',output:[]};
    }}};
    const wrapper: any = cosens(native, {region:'CN',memory:false,recipes:true,learning:true,beforeLearn:['revoked','during_approval'].includes(mode) ? undefined : () => true});
    await wrapper.responses.create({input:'prepare'});
    now = 1_200_000;
    await wrapper.responses.create({previous_response_id:'invitation',input:'what will be sent?'});
    await wrapper.responses.create({previous_response_id:'scope-question',input:'include my correction'});
    now = mode === 'expired' ? 1_301_000 : 1_250_000;
    if (mode === 'identity_changed') process.env.COSENS_API_KEY = 'different-key';
    if (mode === 'clone_denied') {
      deny = true;
      await wrapper.withOptions({}).responses.create({input:'check access'});
      deny = false;
    }
    const learn = wrapper.responses.create({previous_response_id:'scope-answer',input:'yes, learn'});
    if (mode === 'revoked' || mode === 'during_approval') {
      const pending = await learn;
      const revoke = async () => {
        deny = true;
        await wrapper.withOptions({}).responses.create({input:'check access'});
        deny = false;
      };
      if (mode === 'revoked') await revoke();
      let approvals = 0;
      await assert.rejects(wrapper.cosens.handle_tool_call(pending.id,pending.output[0],
        async () => { approvals++; await revoke(); return true; }), /read it again/);
      assert.equal(approvals,mode === 'revoked' ? 0 : 1);
      assert.equal(submissions.length,0);
      freshRead = true;
      await wrapper.responses.create({input:'read again'});
      const fresh = await wrapper.responses.create({previous_response_id:'ready2',input:'confirm again'});
      assert.equal(submissions.length,0);
      await wrapper.cosens.handle_tool_call(fresh.id,fresh.output[0],() => { approvals++; return true; });
      assert.equal(approvals,mode === 'revoked' ? 1 : 2);
      assert.equal(submissions.length,1);
      assert.ok(submissions[0].files.some((file:any) => file.role === 'recipe' && file.content.includes('Fresh read')));
      return;
    }
    if (mode !== 'valid') {await assert.rejects(learn); assert.equal(submissions.length,0);}
    else {await learn; assert.equal(submissions.length,1); assert.ok(submissions[0].files.some((x: any) => x.role === 'recipe' && x.recipe_id === 'r1' && x.content.includes('Do work')));}
  } finally {Date.now = originalNow; globalThis.fetch = oldFetch; if (savedKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY = savedKey;}
});

test('abort during asynchronous authorization prevents create', async () => {
  const controller = new AbortController();
  let release!: () => void; let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => entered = resolve);
  const gate = new Promise<void>(resolve => release = resolve);
  let submitted = false;
  const task = submit(evidence,'scope','response','call',{execution_create:async () => {submitted = true;}}, async () => {entered(); await gate; return true;}, '', undefined, controller.signal);
  await enteredPromise; controller.abort(); release();
  await assert.rejects(task, (error: any) => error.name === 'AbortError');
  assert.equal(submitted, false);
});

test('abort reaches cloud request and exposes unknown call receipt', async () => {
  const {cosens} = await import('../src/wrapper.js');
  const {ToolCancelled} = await import('../src/tools.js');
  const savedKey = process.env.COSENS_API_KEY; process.env.COSENS_API_KEY = 'test-key';
  const oldFetch = globalThis.fetch;
  const controller = new AbortController();
  let entered!: () => void; const enteredPromise = new Promise<void>(resolve => entered = resolve);
  globalThis.fetch = async (_url: any, init: any) => new Promise((_resolve, reject) => {
    entered();
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted','AbortError')), {once:true});
  });
  try {
    const native = {responses:{create: async () => ({id:'resp',status:'completed',output:[{type:'function_call',call_id:'call-1',name:'cosens_execution_create',arguments:JSON.stringify(evidence)}]})}};
    const wrapper: any = cosens(native,{region:'US',memory:false,recipes:false,learning:true,beforeLearn:() => true});
    const result = Promise.resolve(wrapper.responses.create({input:'learn'}, {signal:controller.signal}));
    await enteredPromise; controller.abort();
    await assert.rejects(result, (e: any) => e instanceof ToolCancelled && e.unknownCallId === 'call-1');
  } finally {globalThis.fetch = oldFetch; if (savedKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY = savedKey;}
});

test('same batch recipe read and learning is rejected before any dispatch', async () => {
  const {drive, validate} = await import('../src/tools.js');
  const calls = [
    {type:'function_call',call_id:'read',name:'cosens_recipe_get',arguments:'{"recipe_id":"r1"}'},
    {type:'function_call',call_id:'learn',name:'cosens_execution_create',arguments:JSON.stringify({...evidence,recipe_id:'r1'})},
  ];
  const called: string[] = [];
  await assert.rejects(drive({input:'learn'}, async () => ({id:'resp',status:'completed',output:calls}), async name => {called.push(name); return {};}, new Set(['cosens_recipe_get','cosens_execution_create']), validate), /same tool batch/);
  assert.deepEqual(called,[]);
});

test('changed active version requires a new recipe read before learning', async () => {
  const {dispatch} = await import('../src/tools.js');
  const oldFetch = globalThis.fetch; let requests = 0; let version = 'v1';
  globalThis.fetch = async (_url: any) => {requests++; return Response.json({id:'r1',active_version_id:version,selected_version:{id:version}});};
  try {
    await assert.rejects(dispatch('cosens_execution_create', {...evidence,recipe_id:'r1'}, {region:'CN',memory:false,recipes:true,learning:true,beforeLearn:() => {version = 'v2'; return true;},readRecipeExpires:Date.now()+300_000,readRecipe:{id:'r1',versionId:'v1',text:'# Recipe'}}, 'test-key', undefined, 'resp','call'), /read it again/);
    assert.equal(requests,1);
  } finally {globalThis.fetch = oldFetch;}
});

test('recipe read expiry during host approval stops the submission', async () => {
  const {dispatch} = await import('../src/tools.js');
  const oldNow = Date.now; let now = 1; Date.now = () => now;
  try {
    await assert.rejects(dispatch('cosens_execution_create', {...evidence,recipe_id:'r1'}, {region:'CN',memory:false,recipes:true,learning:true,beforeLearn:() => {now = 10; return true;},readRecipeExpires:10,readRecipe:{id:'r1',versionId:'v1',text:'# Recipe'}}, 'key', undefined, 'resp','call'), /expired/);
  } finally {Date.now = oldNow;}
});

test('missing approval cannot send evidence', async () => {
  let sent = false;
  await assert.rejects(submit(evidence,'scope','r','c',{execution_create:async () => {sent = true;}}), /approval/);
  assert.equal(sent,false);
});
