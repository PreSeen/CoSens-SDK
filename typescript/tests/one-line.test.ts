// Scripted model/service integration; this does not evaluate model decisions.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import OpenAI from 'openai';
import {cosens} from '../src/wrapper.js';

const c = JSON.parse(readFileSync(new URL('../../tests/one-line.json', import.meta.url), 'utf8'));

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
      assert.deepEqual(visible, [...history, {role:'user',content:c.approval}]);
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
    const client = cosens(native, {region:'US', beforeLearn:() => true});
    history = [{role:'user',content:c.first}]; responses.push('Gross sales 100');
    const first = await client.responses.create({model:'m',input:history});
    history = [...history,{role:'assistant',content:first.output_text},{role:'user',content:c.correction}];
    responses.push('Net sales 80. Learn this method?');
    const corrected = await client.responses.create({model:'m',input:history});
    history = [...history,{role:'assistant',content:corrected.output_text}];
    for (const prompt of [c.accept_delivery,c.decline]) {responses.push('ok'); await client.responses.create({model:'m',input:[...history,{role:'user',content:prompt}]});}
    assert.equal(submissions.length,0);
    responses.push('learn','queued'); await client.responses.create({model:'m',input:[...history,{role:'user',content:c.approval}]});
    assert.equal(submissions.length,1); assert.equal(submissions[0].context.content,c.first);
    assert.equal(submissions[0].files.length,3);
    assert.deepEqual(Object.fromEntries(submissions[0].files.map((f:any) => [f.role,f.content])), {input:c.first,artifact:corrected.output_text,feedback:c.correction});
    published = true; // The service's successful publication is simulated, not inferred from queue acceptance.
    const second = cosens(native,{region:'US',beforeLearn:() => true});
    responses.push('read','calculation');
    const result = await second.responses.create({model:'m',input:c.next});
    assert.equal(result.output_text,String(c.expected_net)); assert.equal(reads.length,1); assert.match(reads[0],/sales-weekly$/);
    assert.ok(!requests.some(r => r.path.includes('/memory/') && r.method !== 'GET' && !r.path.endsWith('/user/get') && !r.path.endsWith('/recall')));
    responses.push('poem'); await second.responses.create({model:'m',input:c.unrelated});
    assert.equal(reads.length,1); assert.ok(!JSON.stringify(models.at(-1)).includes(c.first)); assert.ok(!JSON.stringify(models.at(-1)).includes(c.correction));
  } finally {globalThis.fetch=originalFetch; if (oldKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});

test('host denial blocks a scripted learning call', async () => {
  const oldFetch = globalThis.fetch, oldKey = process.env.COSENS_API_KEY; process.env.COSENS_API_KEY='key';
  let submissions = 0, approvals = 0;
  globalThis.fetch = async () => { submissions++; throw Error('must not submit'); };
  const native = new OpenAI({apiKey:'model', fetch:async () => Response.json({id:'r',object:'response',created_at:1,model:'m',status:'completed',output:[{id:'f',type:'function_call',call_id:'c',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)}]})});
  try {
    const client = cosens(native,{region:'CN',memory:false,recipes:false,beforeLearn:() => {approvals++; return false;}});
    await assert.rejects(Promise.resolve(client.responses.create({model:'m',input:c.approval})), (error:any) => error.message === 'CoSens tool processing failed; inspect completed and unknownCallId before retry' && error.cause?.message === 'learning denied by host');
    assert.equal(approvals,1); assert.equal(submissions,0);
  } finally {globalThis.fetch=oldFetch; if (oldKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});

for (const status of ['incomplete','cancelled']) test(`${status} model response does not submit`, async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let submitted=0;
  globalThis.fetch=async () => {submitted++; throw Error('must not submit');};
  const native=new OpenAI({apiKey:'model',fetch:async () => Response.json({id:'r',object:'response',created_at:1,model:'m',status,output:[{id:'f',type:'function_call',call_id:'c',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)}]})});
  try { const client=cosens(native,{region:'US',memory:false,recipes:false}); await client.responses.create({model:'m',input:c.approval}); assert.equal(submitted,0); }
  finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});

test('mixed handoff currently rejects learning when IDs are dropped', async () => {
  const oldKey=process.env.COSENS_API_KEY, oldFetch=globalThis.fetch; process.env.COSENS_API_KEY='key'; let submitted=0;
  globalThis.fetch=async () => {submitted++; return Response.json({id:'e',status:'queued'});};
  const client=cosens(new OpenAI({apiKey:'model'}),{region:'US',memory:false,recipes:false,beforeLearn:() => true});
  try {
    await assert.rejects(client.cosens.handle_tool_call({response_id:'response-1',call_id:'call-1',name:'cosens_execution_create',arguments:JSON.stringify(c.evidence)}), /^Error: learning requires identity, response ID and tool call ID$/);
    assert.equal(submitted,0);
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});
