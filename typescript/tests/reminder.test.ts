import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CAPABILITY, REMINDER, remind } from '../src/reminder.js';
import { cosens } from '../src/wrapper.js';

test('visible events and unicode thresholds', () => {
  const user = {role:'user',content:[{type:'input_text',text:'hello'}]};
  const assistant = (n: number) => ({role:'assistant',status:'completed',content:[{type:'output_text',text:'😀'.repeat(n)}]});
  const tool = (n: number) => ({type:'function_call_output',call_id:String(n),output:'ok'});
  const run = (input: any[]) => { const req = {input,instructions:'native'}; const result = remind(req, null, {learning:true}, true); assert.equal(req.instructions,'native'); return result.instructions as string; };
  const history = [user,assistant(4200),user,assistant(800),tool(1)];
  assert.ok(run(history).includes(REMINDER));
  assert.ok(!run([...history,assistant(1),tool(2)]).includes(REMINDER));
  assert.ok(run([...history,assistant(5000),tool(2)]).includes(REMINDER));
  const batch = [user,tool(1),tool(2),tool(3),tool(4)];
  assert.equal(run(batch).split(REMINDER).length, 2);
  const nextCall = {type:'function_call',call_id:'5'};
  assert.ok(!run([...batch,nextCall,tool(5)]).includes(REMINDER));
  assert.ok(run([...batch,nextCall,tool(5),tool(6)]).includes(REMINDER));
  assert.ok(!run([...history,nextCall,tool(2)]).includes(REMINDER));
  assert.equal(run([user,assistant(5000),user,tool(1),tool(2),tool(3)]).split(REMINDER).length, 2);
  assert.ok(run([user,assistant(4999),user]).includes(REMINDER));
  assert.ok(!run([user,assistant(4000),user,assistant(999),tool(1)]).includes(REMINDER));
  assert.ok(!run([user,assistant(4999),tool(1)]).includes(REMINDER));
  assert.ok(run([user,assistant(5000),tool(1)]).includes(REMINDER));
  assert.ok(run([user,assistant(1),user]).includes(REMINDER));
  assert.ok(run([user,tool(1),tool(2),tool(3)]).includes(REMINDER));
  assert.ok(run([user,tool(1),tool(2),user,tool(3)]).includes(REMINDER));
  assert.ok(!run([user,tool(1),tool(2),{type:'function_call_output',call_id:'cosens_ctx_internal',output:'ok'}]).includes(REMINDER));
  assert.ok(run([user]).includes(CAPABILITY));
  assert.ok(!run([user,{role:'assistant',status:'incomplete',content:'x'.repeat(5000)},tool(1)]).includes(REMINDER));
  const req = {input:[user]}; assert.equal(remind(req, null, {learning:false}),req);
});

test('wrapper sends guidance only with natural calls', async () => {
  const calls: any[] = [];
  const client = {responses:{create: (req: any) => { calls.push(req); return Promise.resolve({output_text:'x'.repeat(5000)}); }}};
  const wrapped = cosens(client, {region:'US',memory:false,recipes:false});
  await wrapped.responses.create({input:'hello',instructions:'native'});
  assert.equal(calls.length,1); assert.equal(calls[0].input,'hello'); assert.equal(calls[0].instructions,'native');
  const disabled = cosens(client, {region:'US',memory:false,recipes:false,learning:false});
  await disabled.responses.create({input:'hello'}); assert.deepEqual(calls.at(-1),{input:'hello'});
});

test('capability requires registration and permitted tool choice', () => {
  const req = {input:'hello'};
  assert.equal(remind(req, null, {learning:true}), req);
  assert.equal(remind(req, null, {learning:false}, true), req);
  assert.ok(remind(req, null, {learning:true}, true).instructions.includes(CAPABILITY));
  for (const tool_choice of ['none', {type:'function',name:'other'}]) {
    const prohibited = {...req, tool_choice};
    assert.equal(remind(prohibited, null, {learning:true}, true), prohibited);
  }
});

test('joint check and memory only', () => {
  const scope = {memory:true, learning:true};
  const tool = {type:'function', function:{name:'cosens_memory_write'}};
  for (const tail of [[], [{role:'user',content:'ok'}], Array(3).fill({role:'tool'})]) {
    const messages = [{role:'assistant',content:'字'.repeat(tail.length ? 1 : 5000)}, ...tail];
    const out = remind({messages,tools:[tool]}, null, scope, true);
    assert.equal(out.messages.length, messages.length + 1);
    assert.ok(out.messages[0].content.includes(REMINDER));
    assert.ok(out.messages[0].content.includes('cosens_memory_write'));
    const req = {tools:[tool.function], input:messages};
    const memory = remind(req, null, {...scope,learning:false}).instructions;
    assert.ok(memory.includes('cosens_memory_write') && !memory.includes(REMINDER));
    assert.equal(remind({...req,tools:[]}, null, scope).instructions, undefined);
  }
});
