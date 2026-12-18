import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import OpenAI from 'openai';
import { cosens } from '../src/wrapper.js';
import { wrapStream } from '../src/stream.js';
import { ToolCancelled } from '../src/tools.js';

const sse = (events: any[]) => new Response(events.map(x => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n', {headers:{'content-type':'text/event-stream'}});
for (const chat of [false,true]) test(`OpenAI ${chat ? 'Chat' : 'Responses'} stream combines split tool calls and continues`, async () => {
  const oldFetch = globalThis.fetch, oldKey = process.env.COSENS_API_KEY;
  process.env.COSENS_API_KEY = 'test-key';
  let executed = 0; const requests: any[] = [];
  globalThis.fetch = (async (url: any) => { if (String(url).endsWith('/api/rsi/recipes')) return Response.json([]); executed++; return Response.json({id:'r1'}); }) as typeof fetch;
  const args = '{"recipe_id":"r1"}';
  const item = {type:'function_call',id:'item1',call_id:'call1',name:'cosens_recipe_get',arguments:args};
  const first = chat ? [
    {id:'res1',choices:[{index:0,delta:{tool_calls:[{index:0,id:'call1',type:'function',function:{name:'cosens_recipe_get',arguments:'{"recipe_'}}]},finish_reason:null}]},
    {id:'res1',choices:[{index:0,delta:{tool_calls:[{index:0,function:{arguments:'id":"r1"}'}}]},finish_reason:null}]},
    {id:'res1',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]},
  ] : [
    {type:'response.created',response:{id:'res1'}},
    {type:'response.output_item.added',output_index:0,item:{...item,arguments:''}},
    {type:'response.function_call_arguments.delta',output_index:0,item_id:'item1',delta:'{"recipe_'},
    {type:'response.function_call_arguments.delta',output_index:0,item_id:'item1',delta:'id":"r1"}'},
    {type:'response.function_call_arguments.done',output_index:0,item_id:'item1',arguments:args},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{id:'res1',status:'completed',output:[item]}},
  ];
  const final = chat ? [{id:'res2',choices:[{index:0,delta:{content:'ok'},finish_reason:null}]},{id:'res2',choices:[{index:0,delta:{},finish_reason:'stop'}]}] : [{type:'response.output_text.delta',delta:'ok'},{type:'response.completed',response:{id:'res2',status:'completed',output:[]}}];
  try {
    const client = cosens(new OpenAI({apiKey:'test',fetch:async (_url,init) => { requests.push(JSON.parse(String(init?.body))); return sse(requests.length === 1 ? first : final); }}), {region:'US',memory:false,recipes:true,learning:false});
    const stream = chat ? await client.chat.completions.create({model:'test',messages:[{role:'user',content:'hi'}],stream:true}) : await client.responses.create({model:'test',input:'hi',stream:true});
    assert.deepEqual(await Array.fromAsync(stream as AsyncIterable<any>),final);
    assert.equal(executed,1); assert.equal(requests.length,2);
    assert.ok(JSON.stringify(requests[1]).includes('call1'));
  } finally { globalThis.fetch = oldFetch; if (oldKey === undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY = oldKey; }
});

test('aborting during dispatch reports unknown call receipt', async () => {
  const abort = new AbortController();
  const events = [{id:'x',choices:[{index:0,delta:{tool_calls:[{index:0,id:'c',type:'function',function:{name:'tool',arguments:'{}'}}]},finish_reason:null}]},{id:'x',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]}];
  const first = {controller:abort, async *[Symbol.asyncIterator]() { yield* events; }};
  const stream = wrapStream(first,{messages:[]},async () => first,async () => { abort.abort(); throw new DOMException('aborted','AbortError'); },new Set(['tool']),()=>{},()=>{},abort.signal);
  await assert.rejects(async () => Array.fromAsync(stream), (e:any) => e instanceof ToolCancelled && e.unknownCallId === 'c' && e.completed.length === 0);
});

test('incomplete tool call never executes and remains visible', async () => {
  const events = [{id:'x',choices:[{index:0,delta:{tool_calls:[{index:0,id:'c',type:'function',function:{name:'tool',arguments:'{"q":'}}]},finish_reason:null}]}];
  const first = {async *[Symbol.asyncIterator]() { yield* events; }}; let count = 0;
  const stream = wrapStream(first,{messages:[]},async () => first,async () => {count++;},new Set(['tool']),()=>{},()=>{});
  assert.deepEqual(await Array.fromAsync(stream),events); assert.equal(count,0);
});

test('mixed batch after an internal round returns remaining events and completed receipt', async () => {
  const chunk = (id:string,name:string) => ({id:'r',choices:[{index:0,delta:{tool_calls:[{index:0,id,type:'function',function:{name,arguments:'{}'}}]},finish_reason:null}]});
  const end = {id:'r',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]};
  const first = {async *[Symbol.asyncIterator]() { yield chunk('one','tool'); yield end; }};
  const second = {async *[Symbol.asyncIterator]() { yield chunk('two','business'); yield end; }};
  let remembered:any;
  const stream = wrapStream(first,{messages:[]},async () => second,async () => ({ok:true}),new Set(['tool']),()=>{},value => {remembered=value;});
  let error:any; try { await Array.fromAsync(stream); } catch (e) { error = e; }
  assert.equal(error?.completed?.[0]?.call_id,'one'); assert.equal(error?.completed?.[0]?.output,'{"ok":true}');
  assert.deepEqual(await Array.fromAsync(error.response),[chunk('two','business'),end]);
  assert.equal(remembered.id,'r'); assert.equal(remembered.choices[0].message.tool_calls[0].id,'two');
});

test('native stream controller abort cancels in-flight tool fetch with unknown receipt', async () => {
  const oldFetch=globalThis.fetch, oldKey=process.env.COSENS_API_KEY; process.env.COSENS_API_KEY='test-key';
  let started!: () => void; const entered = new Promise<void>(r => {started=r;});
  globalThis.fetch = (async (url:any, init:any) => {
    if (String(url).endsWith('/api/rsi/recipes')) return Response.json([]);
    return new Promise<Response>((_resolve,reject) => {started(); init.signal.addEventListener('abort',() => reject(new DOMException('aborted','AbortError')),{once:true});});
  }) as typeof fetch;
  const events=[{id:'r',choices:[{index:0,delta:{tool_calls:[{index:0,id:'c',type:'function',function:{name:'cosens_recipe_get',arguments:'{"recipe_id":"r1"}'}}]},finish_reason:null}]},{id:'r',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]}];
  try {
    const client=cosens(new OpenAI({apiKey:'test',fetch:async () => sse(events)}),{region:'US',memory:false,recipes:true,learning:false});
    const stream=await client.chat.completions.create({model:'m',messages:[{role:'user',content:'hi'}],stream:true});
    const consuming=Array.fromAsync(stream); await entered; stream.controller.abort();
    await assert.rejects(consuming,(e:any) => e instanceof ToolCancelled && e.unknownCallId === 'c');
  } finally {globalThis.fetch=oldFetch; if(oldKey===undefined) delete process.env.COSENS_API_KEY; else process.env.COSENS_API_KEY=oldKey;}
});


test('handoff after emitted text remembers later host tool IDs', async () => {
  const chunk=(id:string,name:string) => ({id:'r2',choices:[{index:0,delta:{tool_calls:[{index:0,id,type:'function',function:{name,arguments:'{}'}}]},finish_reason:null}]});
  const end={id:'r2',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]};
  const first={async *[Symbol.asyncIterator]() {yield chunk('one','tool'); yield end;}};
  const text={id:'r2',choices:[{index:0,delta:{content:'hello'},finish_reason:null}]};
  const second={async *[Symbol.asyncIterator]() {yield text; yield chunk('two','business'); yield end;}};
  let remembered:any; const stream=wrapStream(first,{messages:[]},async()=>second,async()=>({ok:true}),new Set(['tool']),()=>{},x=>{remembered=x;});
  const seen:any[]=[]; let error:any; try {for await (const e of stream) seen.push(e);} catch(e) {error=e;}
  assert.deepEqual(seen,[text]); assert.deepEqual(await Array.fromAsync(error.response),[chunk('two','business'),end]);
  assert.equal(remembered.id,'r2'); assert.equal(remembered.choices[0].message.tool_calls[0].id,'two');
});

for (const mode of ['abort','eof'] as const) test(`real OpenAI handoff ${mode} does not remember partial IDs`, async () => {
  const internal=[{id:'r1',choices:[{index:0,delta:{tool_calls:[{index:0,id:'one',type:'function',function:{name:'tool',arguments:'{}'}}]},finish_reason:null}]},{id:'r1',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]}];
  const partial={id:'r2',choices:[{index:0,delta:{tool_calls:[{index:0,id:'partial',type:'function',function:{name:'business',arguments:'{}'}}]},finish_reason:null}]};
  const first={async *[Symbol.asyncIterator]() {yield* internal;}};
  const native=new OpenAI({apiKey:'test',maxRetries:0,fetch:async (_url,init) => {
    const encoder=new TextEncoder();
    return new Response(new ReadableStream({start(controller) {
      const text = {id:'r2',choices:[{index:0,delta:{content:'hello'},finish_reason:null}]};
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(text)}\n\ndata: ${JSON.stringify(partial)}\n\n`));
      if (mode === 'eof') controller.close();
      else init?.signal?.addEventListener('abort',()=>controller.error(new DOMException('aborted','AbortError')),{once:true});
    }}),{headers:{'content-type':'text/event-stream'}});
  }});
  const second=await native.chat.completions.create({model:'test',messages:[{role:'user',content:'hi'}],stream:true});
  let remembered:any;
  const stream=wrapStream(first,{messages:[]},async()=>second,async()=>({ok:true}),new Set(['tool']),()=>{},x=>{remembered=x;});
  let handoff:any; try {await Array.fromAsync(stream);} catch(e) {handoff=e;}
  const iterator=handoff.response[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value.choices[0].delta.tool_calls[0].id,'partial');
  if (mode === 'abort') handoff.response.controller.abort();
  try { while (!(await iterator.next()).done) {} } catch (error) { if (mode !== 'abort') throw error; }
  assert.equal(remembered,undefined);
});

for (const mode of ['abort','eof'] as const) test(`real OpenAI host ${mode} does not remember partial IDs`, async () => {
  const text={id:'r3',choices:[{index:0,delta:{content:'hello'},finish_reason:null}]};
  const partial={id:'r3',choices:[{index:0,delta:{tool_calls:[{index:0,id:'partial',type:'function',function:{name:'business',arguments:'{}'}}]},finish_reason:null}]};
  const native=new OpenAI({apiKey:'test',maxRetries:0,fetch:async (_url,init) => new Response(new ReadableStream({start(controller) {
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(text)}\n\ndata: ${JSON.stringify(partial)}\n\n`));
    if (mode === 'eof') controller.close();
    else init?.signal?.addEventListener('abort',()=>controller.error(new DOMException('aborted','AbortError')),{once:true});
  }}),{headers:{'content-type':'text/event-stream'}})});
  const first=await native.chat.completions.create({model:'test',messages:[{role:'user',content:'hi'}],stream:true});
  let remembered:any; const stream=wrapStream(first,{messages:[]},async()=>first,async()=>({}),new Set(['tool']),()=>{},x=>{remembered=x;});
  const iterator=stream[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value.choices[0].delta.content,'hello');
  assert.equal((await iterator.next()).value.choices[0].delta.tool_calls[0].id,'partial');
  if (mode === 'abort') stream.controller!.abort();
  try { while (!(await iterator.next()).done) {} } catch (error) { if (mode !== 'abort') throw error; }
  assert.equal(remembered,undefined);
});

test('real OpenAI Chat multiple choices hand off both tool IDs even when indexes overlap', async () => {
  const call=(id:string,name:string) => ({index:0,id,type:'function',function:{name,arguments:'{}'}});
  const events=[{id:'r',choices:[{index:0,delta:{tool_calls:[call('a','tool')]},finish_reason:null},{index:1,delta:{tool_calls:[call('b','business')]},finish_reason:null}]},{id:'r',choices:[{index:0,delta:{},finish_reason:'tool_calls'},{index:1,delta:{},finish_reason:'tool_calls'}]}];
  const native=new OpenAI({apiKey:'test',fetch:async()=>sse(events)});
  const first=await native.chat.completions.create({model:'test',messages:[{role:'user',content:'hi'}],stream:true,n:2});
  let remembered:any, executed=0;
  const stream=wrapStream(first,{messages:[],n:2},async()=>first,async()=>{executed++;},new Set(['tool']),()=>{},x=>{remembered=x;});
  assert.deepEqual(await Array.fromAsync(stream),events); assert.equal(executed,0);
  assert.deepEqual(remembered.choices.flatMap((c:any)=>c.message.tool_calls.map((x:any)=>x.id)).sort(),['a','b']);
});

for (const mode of ['abort','eof'] as const) test(`real OpenAI Responses host ${mode} does not remember partial IDs`, async () => {
  const text={type:'response.output_text.delta',delta:'hello'};
  const partial={type:'response.output_item.added',output_index:1,item:{type:'function_call',id:'item',call_id:'partial',name:'business',arguments:''}};
  const native=new OpenAI({apiKey:'test',maxRetries:0,fetch:async (_url,init) => new Response(new ReadableStream({start(controller) {
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(text)}\n\ndata: ${JSON.stringify(partial)}\n\n`));
    if (mode === 'eof') controller.close();
    else init?.signal?.addEventListener('abort',()=>controller.error(new DOMException('aborted','AbortError')),{once:true});
  }}),{headers:{'content-type':'text/event-stream'}})});
  const first=await native.responses.create({model:'test',input:'hi',stream:true});
  let remembered:any; const stream=wrapStream(first,{input:'hi'},async()=>first,async()=>({}),new Set(['tool']),()=>{},x=>{remembered=x;});
  const iterator=stream[Symbol.asyncIterator](); assert.equal((await iterator.next()).value.type,text.type); assert.equal((await iterator.next()).value.item.call_id,'partial');
  if (mode === 'abort') stream.controller!.abort();
  try { while (!(await iterator.next()).done) {} } catch (error) { if (mode !== 'abort') throw error; }
  assert.equal(remembered,undefined);
});
