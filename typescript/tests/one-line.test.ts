// Scripted model/service integration; this does not evaluate model decisions.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import OpenAI from 'openai';
import {cosens} from '../src/wrapper.js';

const c = JSON.parse(readFileSync(new URL('../../tests/one-line.json', import.meta.url), 'utf8'));

const assertStatusGuidance = (body:any, chat = false) => {
  const descriptions = Object.fromEntries(body.tools.map((tool:any) => {const item = chat ? tool.function : tool; return [item.name,item.description];})) as Record<string,string>;
  for (const name of ['cosens_execution_create','cosens_execution_get']) {
    for (const phrase of ['Respect output-only requests', 'Report the exact status','queued means only accepted','running means learning is still in progress','For queued or running, do not claim learning is completed or published','promise automatic adoption','Do not promise proactive notification or automatic tracking', 'completed does not mean published','Future use depends on the Agent','Query the execution when needed for the current task or when asked']) assert.ok(descriptions[name].includes(phrase), `${name}: ${phrase}`);
  }
};

test('two sessions with a scripted model and services', async () => {
  const originalFetch = globalThis.fetch, oldKey = process.env.COSENS_API_KEY;
  process.env.COSENS_API_KEY = 'cosens-test-key';
  const requests: {method:string; path:string}[] = [], submissions:any[] = [], reads:string[] = [], models:any[] = [];
  let published = false;
  const responses:string[] = [];
  let history: {role: 'user'|'assistant'; content: string}[] = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url)).pathname, method = init.method ?? 'GET';
    requests.push({method, path});
    if (path.endsWith('/user/get')) return Response.json({profile:'amounts in units'});
    if (path.endsWith('/recall')) return Response.json({items:[]});
    if (path.endsWith('/recipes')) return Response.json(published ? [{recipe_id:c.recipe.id, name:'Weekly sales', description:'Sales and refunds', active_version_id:c.recipe.version}] : []);
    if (path.includes('/recipes/')) {
      reads.push(path);
      return Response.json({id:c.recipe.id, active_version_id:c.recipe.version, selected_version:{id:c.recipe.version, content:{name:'Weekly sales', description:'Sales and refunds', instructions:c.recipe.method}}});
    }
    if (path.endsWith('/executions') && method === 'POST') { submissions.push(JSON.parse(String(init.body))); return Response.json({id:'e1',status:'queued'}); }
    throw Error(`${method} ${path}`);
  };
  const native = new OpenAI({apiKey:'model-key', fetch:async (_url, init) => {
    const body = JSON.parse(String(init?.body)); models.push(body);
    let response = responses.shift(); assert.ok(response);
    let output:any[];
    if (response === 'learn') {
      const visible = body.input.slice(0, 5);
      assert.deepEqual(visible, [...history, {role:'user',content:c.accept_delivery}]);
      const evidence = {task_summary:visible[0].content, input_text:visible[0].content, artifact:visible[3].content, feedback:visible[2].content};
      output = [{type:'function_call',id:'f-learn',call_id:'learn',name:'cosens_execution_create',arguments:JSON.stringify(evidence)}];
    }
    else if (response === 'read') {
      assert.match(JSON.stringify(body), /sales-weekly/);
      assert.ok(!JSON.stringify(body).includes(c.first) && !JSON.stringify(body).includes(c.correction));
      output = [{type:'function_call',id:'f-read',call_id:'read',name:'cosens_recipe_get',arguments:JSON.stringify({recipe_id:c.recipe.id})}];
    } else {
      if (response === 'calculation') {assert.ok(JSON.stringify(body).includes(c.recipe.method)); response = String(150 - 30);}
      output = [{id:'msg',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:response,annotations:[]}]}];
    }
    return Response.json({id:'response-'+models.length, object:'response',created_at:1,model:'m',status:'completed',output});
  }});
  try {
    const client = cosens(native, {region:'US'});
    history = [{role:'user',content:c.first}]; responses.push('Gross sales 100');
    const first = await client.responses.create({model:'m',input:history});
    history = [...history,{role:'assistant',content:first.output_text},{role:'user',content:c.correction}];
    responses.push('Net sales 80.');
    const corrected = await client.responses.create({model:'m',input:history});
    history = [...history,{role:'assistant',content:corrected.output_text}];
    responses.push('ok'); await client.responses.create({model:'m',input:[...history,{role:'user',content:c.decline}]});
    assert.equal(submissions.length,0);
    responses.push('learn','queued'); await client.responses.create({model:'m',input:[...history,{role:'user',content:c.accept_delivery}]});
    assertStatusGuidance(models.at(-1));
    assert.equal(submissions.length,1); assert.equal(submissions[0].context.content,c.first);
    assert.equal(submissions[0].files.length,3);
    assert.deepEqual(Object.fromEntries(submissions[0].files.map((f:any) => [f.role,f.content])), {input:c.first,artifact:corrected.output_text,feedback:c.correction});
    published = true; // The service's successful publication is simulated, not inferred from queue acceptance.
    const second = cosens(native,{region:'US'});
    responses.push('read','calculation');
    const result = await second.responses.create({model:'m',input:c.next});
    assert.equal(result.output_text,String(c.expected_net)); assert.equal(reads.length,1); assert.match(reads[0],/sales-weekly$/);
    assert.ok(!requests.some(r => r.path.includes('/memory/') && r.method !== 'GET' && !r.path.endsWith('/user/get') && !r.path.endsWith('/recall')));
    responses.push('poem'); await second.responses.create({model:'m',input:c.unrelated});
    assert.equal(reads.length,1); assert.ok(!JSON.stringify(models.at(-1)).includes(c.first)); assert.ok(!JSON.stringify(models.at(-1)).includes(c.correction));
  } finally {globalThis.fetch=originalFetch; if (oldKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});

test('learning:false blocks a scripted learning call', async () => {
  const oldFetch = globalThis.fetch, oldKey = process.env.COSENS_API_KEY; process.env.COSENS_API_KEY='key';
  let submissions = 0;
  globalThis.fetch = async () => { submissions++; throw Error('must not submit'); };
  const native = new OpenAI({apiKey:'model', fetch:async () => Response.json({id:'r',object:'response',created_at:1,model:'m',status:'completed',output:[{id:'f',type:'function_call',call_id:'c',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)}]})});
  try {
    const client = cosens(native,{region:'CN',memory:false,recipes:false,learning:false});
    const response = await client.responses.create({model:'m',input:c.accept_delivery});
    await assert.rejects(client.cosens.handle_tool_call(response.id,response.output[0]),/unknown or expired/);
    assert.equal(submissions,0);
  } finally {globalThis.fetch=oldFetch; if (oldKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});

for (const status of ['incomplete','cancelled']) test(`${status} model response does not submit`, async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let submitted=0;
  globalThis.fetch=async () => {submitted++; throw Error('must not submit');};
  const native=new OpenAI({apiKey:'model',fetch:async () => Response.json({id:'r',object:'response',created_at:1,model:'m',status,output:[{id:'f',type:'function_call',call_id:'c',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)}]})});
  try { const client=cosens(native,{region:'US',memory:false,recipes:false}); await client.responses.create({model:'m',input:c.accept_delivery}); assert.equal(submitted,0); }
  finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});

test('mixed handoff learning preserves the original response and call IDs', async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let submitted=0; let destination:any, body:any;
  globalThis.fetch=async (url,init) => {submitted++; destination={url:String(url),headers:init?.headers}; body=JSON.parse(String(init?.body)); return Response.json({id:'e',status:'queued'});};
  const native=new OpenAI({apiKey:'model',fetch:async () => Response.json({id:'response-1',object:'response',created_at:1,model:'m',status:'completed',output:[
    {type:'function_call',id:'item-1',call_id:'call-1',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)},
    {type:'function_call',id:'item-2',call_id:'call-2',name:'host_tool',arguments:'{}'}]})});
  const client=cosens(native,{region:'US',virtualUserId:'vu',memory:false,recipes:false});
  try {
    const request=client.responses.create({model:'m',input:'learn'});
    const response=await request;
    assert.equal(await request,response);
    process.env.COSENS_API_KEY='changed';
    const call=response.output[0] as any;
    await assert.rejects(client.cosens.handle_tool_call(response.id,{...call,arguments:'{}'}),/does not match/);
    await assert.rejects(client.cosens.handle_tool_call('other',call),/unknown or expired/);
    await assert.rejects((client.cosens.handle_tool_call as any)(response.id,call,() => false), /no longer accepts/);
    assert.equal(submitted,0);
    const receipts=await Promise.all([client.cosens.handle_tool_call(response.id,call),client.cosens.handle_tool_call(response.id,call)]);
    assert.equal((receipts[0] as any).id,'e'); assert.deepEqual(receipts[0],receipts[1]);
    assert.deepEqual(await client.cosens.handle_tool_call(response.id,call),receipts[0]); assert.equal(submitted,1);
    assert.equal(new Headers(destination.headers).get('authorization'),'Bearer key'); assert.equal(new Headers(destination.headers).get('x-virtual-user-id'),'vu');
    const identity=createHash('sha256').update(['US','vu','key'].join('\0')).digest('hex');
    const expected=createHash('sha256').update(JSON.stringify([identity,'response-1','call-1'])).digest('hex');
    assert.equal(body.idempotency_key,expected);
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});


test('Chat mixed handoff retains the unknown outcome on retry', async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let attempts=0;
  globalThis.fetch=async () => {attempts++; throw Error('unknown result');};
  const native=new OpenAI({apiKey:'model',fetch:async (_url, init) => {assertStatusGuidance(JSON.parse(String(init?.body)), true); return Response.json({id:'chat-response',object:'chat.completion',created:1,model:'m',choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[
    {id:'chat-call',type:'function',function:{name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)}},
    {id:'host',type:'function',function:{name:'host_tool',arguments:'{}'}}]}}]});}});
  const client=cosens(native,{region:'CN',memory:false,recipes:false});
  try {
    const response=await client.chat.completions.create({model:'m',messages:[{role:'user',content:'learn'}]});
    for (let i=0;i<2;i++) await assert.rejects(client.cosens.handle_tool_call(response.id,response.choices[0].message.tool_calls![0]));
    assert.equal(attempts,1);
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});


test('handoff after Recipe read retains receipt and baseline', async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let models=0; const submissions:any[]=[];
  globalThis.fetch=async (url,init={}) => {
    const path=new URL(String(url)).pathname;
    if (path.endsWith('/recipes')) return Response.json([]);
    if (path.includes('/recipes/')) return Response.json({id:c.recipe.id,active_version_id:c.recipe.version,selected_version:{id:c.recipe.version,content:{name:'Weekly',description:'Sales',instructions:c.recipe.method}}});
    if (path.endsWith('/executions')) {submissions.push(JSON.parse(String(init.body))); return Response.json({id:'e',status:'queued'});}
    throw Error(path);
  };
  const native=new OpenAI({apiKey:'model',fetch:async () => {
    models++;
    const output=models===1 ? [{type:'function_call',id:'read-item',call_id:'read',name:'cosens_recipe_get',arguments:JSON.stringify({recipe_id:c.recipe.id})}] : [
      {type:'function_call',id:'learn-item',call_id:'learn',name:'cosens_execution_create',arguments:JSON.stringify({...c.evidence,recipe_id:c.recipe.id})},
      {type:'function_call',id:'host-item',call_id:'host',name:'host_tool',arguments:'{}'}];
    return Response.json({id:'response-'+models,object:'response',created_at:1,model:'m',status:'completed',output});
  }});
  const client=cosens(native,{region:'US',memory:false});
  try {
    let handoff:any;
    try {await client.responses.create({model:'m',input:'learn'});} catch (e) {handoff=e;}
    assert.equal(handoff.completed[0].call_id,'read'); assert.equal(handoff.request.input.at(-1).call_id,'read');
    const receipt:any=await client.cosens.handle_tool_call(handoff.response.id,handoff.response.output[0]);
    assert.equal(receipt.id,'e'); assert.equal(submissions.length,1); assert.equal(submissions[0].files.find((f:any) => f.role === 'recipe').recipe_id,c.recipe.id);
    const independent=await client.responses.create({model:'m',input:'another chain'});
    await assert.rejects(client.cosens.handle_tool_call(independent.id,independent.output[0]),/recipe must be read/);
    assert.equal(submissions.length,1);
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});


test('concurrent chains with same response ID are ambiguous', async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let submissions=0;
  globalThis.fetch=async () => {submissions++; return Response.json({id:'e'});};
  const native=new OpenAI({apiKey:'model',fetch:async () => Response.json({id:'same',object:'response',created_at:1,model:'m',status:'completed',output:[
    {type:'function_call',id:'item',call_id:'same-call',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)},
    {type:'function_call',id:'host-item',call_id:'host',name:'host_tool',arguments:'{}'}]})});
  const client=cosens(native,{region:'US',memory:false,recipes:false});
  try {
    const responses=await Promise.all(['a','b'].map(input => client.responses.create({model:'m',input})));
    for (const response of responses) await assert.rejects(client.cosens.handle_tool_call(response.id,response.output[0]),/unknown or expired/);
    assert.equal(submissions,0);
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});


test('reentry from fetch shares the in-flight submission', async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let requests=0; let nested:Promise<unknown>|undefined; let response:any; let client:any;
  globalThis.fetch=async () => {requests++; nested=client.cosens.handle_tool_call(response.id,response.output[0]); return Response.json({id:'e',status:'queued'});};
  const native=new OpenAI({apiKey:'model',fetch:async () => Response.json({id:'r',object:'response',created_at:1,model:'m',status:'completed',output:[
    {type:'function_call',id:'item',call_id:'call',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)},
    {type:'function_call',id:'host-item',call_id:'host',name:'host_tool',arguments:'{}'}]})});
  client=cosens(native,{region:'US',memory:false,recipes:false});
  try {
    response=await client.responses.create({model:'m',input:'learn'});
    const result=await client.cosens.handle_tool_call(response.id,response.output[0]);
    assert.deepEqual(await nested,result); assert.equal(requests,1);
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});

test('handoff capacity preserves pending calls and expires collisions', async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch, oldNow=Date.now; process.env.COSENS_API_KEY='key'; let now=0, id='first', requests=0; let release!:()=>void, started!:()=>void;
  const gate=new Promise<void>(resolve => {release=resolve;}), inFlight=new Promise<void>(resolve => {started=resolve;});
  Date.now=() => now;
  globalThis.fetch=async () => {requests++; started(); await gate; return Response.json({id:'e',status:'queued'});};
  const native=new OpenAI({apiKey:'model',fetch:async () => Response.json({id,object:'response',created_at:1,model:'m',status:'completed',output:[
    {type:'function_call',id:'item',call_id:'call',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)},
    {type:'function_call',id:'host-item',call_id:'host',name:'host_tool',arguments:'{}'}]})});
  const client=cosens(native,{region:'US',memory:false,recipes:false});
  try {
    const first=await client.responses.create({model:'m',input:'learn'});
    const pending=client.cosens.handle_tool_call(first.id,first.output[0]);
    await inFlight;
    for(let i=0;i<511;i++){id=String(i); await client.responses.create({model:'m',input:'learn'});}
    id='overflow'; const overflow=await client.responses.create({model:'m',input:'learn'});
    await assert.rejects(client.cosens.handle_tool_call(overflow.id,overflow.output[0]),/unknown or expired/);
    assert.match((client as any)[Symbol.for('cosens.scope')].lastDiagnostic,/capacity full/);
    id='first'; await client.responses.create({model:'m',input:'learn'});
    await assert.rejects(client.cosens.handle_tool_call(first.id,first.output[0]),/unknown or expired/);
    now=301_000; id='new'; await client.responses.create({model:'m',input:'learn'});
    id='first'; await client.responses.create({model:'m',input:'learn'});
    await assert.rejects(client.cosens.handle_tool_call(first.id,first.output[0]),/unknown or expired/);
    release(); await pending; assert.equal(requests,1);
    const fresh=await client.responses.create({model:'m',input:'learn'});
    await client.cosens.handle_tool_call(fresh.id,fresh.output[0]); assert.equal(requests,2);
  } finally {release(); Date.now=oldNow; globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});


for (const invalid of ['incomplete','empty','duplicate','missing-key']) test(`ineligible ${invalid} response invalidates existing handoff across keys`, async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='first-key'; let submissions=0, count=0;
  globalThis.fetch=async () => {submissions++; return Response.json({id:'e'});};
  const native=new OpenAI({apiKey:'model',fetch:async () => {
    count++;
    const call={type:'function_call',id:'item',call_id:'call',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)};
    const host={type:'function_call',id:'host-item',call_id:'host',name:'host_tool',arguments:'{}'};
    const output=count===1 ? [call,host] : invalid==='empty' ? [] : invalid==='duplicate' ? [call,call] : [call,host];
    return Response.json({id:'same',object:'response',created_at:1,model:'m',status:count===2 && invalid==='incomplete' ? 'incomplete':'completed',output});
  }});
  const client=cosens(native,{region:'US',memory:false,recipes:false});
  try {
    const request=client.responses.create({model:'m',input:'first'});
    const first=await request;
    assert.equal(await request,first);
    if (invalid === 'missing-key') delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY='second-key';
    if (invalid === 'duplicate') await assert.rejects(Promise.resolve(client.responses.create({model:'m',input:'second'})),/invalid or duplicate/);
    else await client.responses.create({model:'m',input:'second'});
    await assert.rejects(client.cosens.handle_tool_call(first.id,first.output[0]),/unknown or expired/);
    assert.equal(submissions,0);
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});


for (const mode of ['await','withResponse']) test(`image-only native ${mode} observes response collisions`, async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let submissions=0, count=0;
  globalThis.fetch=async () => {submissions++; return Response.json({id:'e'});};
  const native=new OpenAI({apiKey:'model',fetch:async () => {
    count++;
    const output=count===1 ? [
      {type:'function_call',id:'item',call_id:'call',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)},
      {type:'function_call',id:'host-item',call_id:'host',name:'host_tool',arguments:'{}'}] : [];
    return Response.json({id:'same',object:'response',created_at:1,model:'m',status:'completed',output},{headers:{'x-request-id':'image-request'}});
  }});
  const client=cosens(native,{region:'US',memory:false,recipes:false});
  try {
    const first=await client.responses.create({model:'m',input:'learn'});
    const image=client.responses.create({model:'m',input:[{role:'user',content:[{type:'input_image',image_url:'https://example.com/a.png',detail:'auto'}]}]});
    assert.equal(typeof image.withResponse,'function');
    if (mode==='withResponse') {
      const result=await image.withResponse(); assert.equal(result.data.id,'same'); assert.equal(result.response.headers.get('x-request-id'),'image-request');
    } else {
      const result=await image; assert.equal(result.id,'same'); assert.equal(await image,result);
    }
    await assert.rejects(client.cosens.handle_tool_call(first.id,first.output[0]),/unknown or expired/);
    assert.equal(submissions,0);
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});


test('unrelated image-only response leaves prior handoff available', async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let submissions=0, count=0;
  globalThis.fetch=async () => {submissions++; return Response.json({id:'e',status:'queued'});};
  const native=new OpenAI({apiKey:'model',fetch:async () => {
    count++;
    const output=count===1 ? [
      {type:'function_call',id:'item',call_id:'call',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)},
      {type:'function_call',id:'host-item',call_id:'host',name:'host_tool',arguments:'{}'}] : [];
    return Response.json({id:count===1?'first':'other',object:'response',created_at:1,model:'m',status:'completed',output});
  }});
  const client=cosens(native,{region:'US',memory:false,recipes:false});
  try {
    const first=await client.responses.create({model:'m',input:'learn'});
    const image=client.responses.create({model:'m',input:[{role:'user',content:[{type:'input_image',image_url:'https://example.com/a.png',detail:'auto'}]}]});
    assert.equal((await image.withResponse()).data.id,'other');
    assert.equal((await image).id,'other');
    assert.equal((await client.cosens.handle_tool_call(first.id,first.output[0]) as any).id,'e');
    assert.equal(submissions,1);
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});


for (const invalidKey of [undefined,'bad key']) for (const collides of [true,false]) test(`${invalidKey ? 'invalid' : 'missing'} key passthrough ${collides ? 'matching' : 'unrelated'} response ID`, async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let submissions=0, count=0;
  globalThis.fetch=async () => {submissions++; return Response.json({id:'e',status:'queued'});};
  const native=new OpenAI({apiKey:'model',fetch:async () => {
    count++;
    const output=count===1 ? [
      {type:'function_call',id:'item',call_id:'call',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)},
      {type:'function_call',id:'host-item',call_id:'host',name:'host_tool',arguments:'{}'}] : [];
    return Response.json({id:count===1||collides?'same':'other',object:'response',created_at:1,model:'m',status:'completed',output});
  }});
  const client=cosens(native,{region:'US',memory:false,recipes:false});
  try {
    const first=await client.responses.create({model:'m',input:'learn'});
    if (invalidKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=invalidKey;
    const second=client.responses.create({model:'m',input:'independent'});
    assert.equal((await second.withResponse()).data.id,collides?'same':'other');
    if (collides) {
      await assert.rejects(client.cosens.handle_tool_call(first.id,first.output[0]),/unknown or expired/);
      assert.equal(submissions,0);
    } else {
      assert.equal((await client.cosens.handle_tool_call(first.id,first.output[0]) as any).id,'e');
      assert.equal(submissions,1);
    }
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});

test('the default client submits a model-selected learning call without a prompt for consent', async t => {
  const key = process.env.COSENS_API_KEY, original = globalThis.fetch;
  process.env.COSENS_API_KEY = 'test-key';
  t.after(() => {
    globalThis.fetch = original;
    if (key === undefined) delete process.env.COSENS_API_KEY;
    else process.env.COSENS_API_KEY = key;
  });
  let submitted = 0;
  globalThis.fetch = async () => {
    submitted++;
    return Response.json({id:'execution-1',status:'queued'});
  };
  const call = {type:'function_call',id:'item',call_id:'call',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)};
  const requests:any[] = [];
  const native = new OpenAI({apiKey:'model',fetch: async (_url,init) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({id:'resp-'+requests.length,object:'response',created_at:1,model:'m',
      status:'completed',output:requests.length === 1 ? [call] : []});
  }});
  const client = cosens(native, {region:'US',memory:false,recipes:false});
  const response = await client.responses.create({model:'m',input:c.accept_delivery});
  assert.equal(response.id,'resp-2');
  assert.equal(submitted,1);
  const tool = requests[0].tools.find((t:any) => t.name === 'cosens_execution_create');
  assert.match(tool.description,/Decide autonomously/);
  assert.match(tool.description,/Respect refusals/);
  assert.match(requests[0].instructions,/无需先询问用户/);
  assert.equal(requests[1].input.at(-1).call_id,call.call_id);
});

test('legacy host callback cannot silently become autonomous learning', () => {
  const oldOptions = {region:'US' as const, beforeLearn:() => false};
  assert.throws(() => cosens({},oldOptions), /learning: false/);
});

test('memory deletion is automatic', async t => {
  const key = process.env.COSENS_API_KEY, original = globalThis.fetch;
  process.env.COSENS_API_KEY = 'test-key';
  t.after(() => {
    globalThis.fetch = original;
    if (key === undefined) delete process.env.COSENS_API_KEY;
    else process.env.COSENS_API_KEY = key;
  });
  const urls:string[] = [];
  const identities: (string | null)[] = [];
  globalThis.fetch = async (url, init) => {
    urls.push(String(url));
    if (String(url).endsWith('/delete')) identities.push(new Headers(init?.headers).get('X-Virtual-User-Id'));
    return Response.json({});
  };
  const call = {type:'function_call',id:'item',call_id:'call',name:'cosens_memory_delete',arguments:JSON.stringify({uuid:'id',target_type:'episode'})};
  const native = new OpenAI({apiKey:'model',fetch: async () => Response.json({
    id:'resp',object:'response',created_at:1,model:'m',status:'completed',output:urls.some(url=>url.endsWith('/delete'))?[]:[call],
  })});
  const disabled = cosens(native, {region:'US',memory:false,recipes:false});
  await disabled.responses.create({model:'m',input:'show my notes'});
  assert.deepEqual(identities, []);
  const client = cosens(native, {region:'US',virtualUserId:'vu',recipes:false});
  const response = await client.responses.create({model:'m',input:'forget this note'});
  assert.deepEqual(identities, ['vu']);
  assert.equal(response.output.length,0); assert.equal(urls.filter(url=>url.endsWith('/delete')).length,1);
});
