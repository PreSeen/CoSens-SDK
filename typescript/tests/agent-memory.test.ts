import assert from 'node:assert/strict';
import {test} from 'node:test';
import {dispatch, definitions, validate, drive} from '../src/tools.js';
import {memoryGet} from '../src/memory.js';

test('agent tools preserve identity and carry real recall results into feedback', async t => {
  const seen: any[] = [];
  const recall = {
    recall_id: 'r1',
    memories: [{uuid: 'relation-1', sources: ['s1']}],
    sources: {s1: {episode_uuid: 'episode-1'}},
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const headers = new Headers(init?.headers);
    seen.push([new URL(String(url)).pathname, JSON.parse(String(init?.body)), headers.get('x-virtual-user-id'), headers.get('authorization')]);
    return Response.json(String(url).endsWith('memory_recall') ? recall : {ok:true});
  });
  const scope = {region:'US',virtualUserId:'vu_a',memory:true,recipes:false};
  const args = {query:'project',detailed:true,start_time:'2020',sort_by:'relevance'};
  const snapshot = structuredClone(args);
  const result = await dispatch('cosens_memory_recall',args,scope,'key');
  assert.deepEqual(result, recall);
  await dispatch('cosens_memory_get',{uuid:result.sources.s1.episode_uuid,hops:1},scope,'key');
  await dispatch('cosens_timeline_get',{thread_id:'t',include_episodes:false},scope,'key');
  await dispatch('cosens_recall_feedback',{items:[{recall_id:result.recall_id,uuid:result.memories[0].uuid,verdict:'used'}]},scope,'key');
  assert.deepEqual(args,snapshot);
  assert.deepEqual(seen.map(x=>x[0]), ['memory_recall','memory_get','timeline_get','recall_feedback'].map(x=>'/api/memory/sdk/'+x));
  assert.deepEqual(seen[0][1],args);
  assert.ok(seen.every(x=>x[2] === 'vu_a' && x[3] === 'Bearer key'));
  assert.equal(seen[1][1].uuid, 'episode-1');
  assert.deepEqual(seen[3][1].items, [{recall_id: 'r1', uuid: 'relation-1', verdict: 'used'}]);
  assert.throws(()=>validate('cosens_memory_get',{uuid:'x',user_id:'victim'}));
  assert.throws(()=>validate('cosens_recall_feedback',{items:[{recall_id:'r',uuid:'u',verdict:'bad'}]}));
  assert.throws(()=>memoryGet({uuid:'x',graph_id:'victim'} as never));
  assert.equal(definitions(true,true,true).length, 8);
  assert.equal(definitions(true,true,true,true).length, 9);
  assert.throws(() => validate('cosens_memory_delete', {uuid:'known',target_type:'episode',virtual_user_id:'other'}));
  assert.ok(!definitions(true,true,true).some(x=>['cosens_recall_feedback','cosens_execution_cancel','cosens_execution_clarification_answer'].includes(x.name)));
});

test('feedback failure is visible without aborting the agent', async t => {
  const { recallFeedback, MemoryError } = await import('../src/memory.js');
  t.mock.method(globalThis, 'fetch', async () => Response.json({detail:'private server message'}, {status:404}));
  const scope = {region:'US',virtualUserId:'vu_a',memory:true,recipes:false};
  const items = [{recall_id:'r',uuid:'u',verdict:'used' as const}];
  assert.deepEqual(await dispatch('cosens_recall_feedback',{items},scope,'key'),
    {ok:false,error:'feedback_unconfirmed',status:404,retry:false});
  await assert.rejects(recallFeedback({items,baseUrl:'https://example.test',apiKey:'key'}),MemoryError);
  await assert.rejects(dispatch('cosens_memory_get',{uuid:'u'},scope,'key'),MemoryError);
});

test('invalid memory call continues without replay or partial dispatch', async () => {
  const seen: string[] = [];
  const send = async (name:string) => { seen.push(name); return {ok:true}; };
  const call = (name:string, args:unknown) => ({type:'function_call', call_id:name, name, arguments:JSON.stringify(args)});
  const read = call('cosens_memory_get', {uuid:'abc'});
  const bad = call('cosens_recall_feedback', {items:[{uuid:'abc',recall_id:'private',verdict:['private']}]});
  const write = call('cosens_memory_write', {data:'private',created_at:'2025-01-01T00:00:00Z'});
  const turns = [[read],[bad],[],[write,bad]];
  const create = async (request:any) => {
    const output = turns.shift()!;
    if (!output.length) assert.deepEqual(JSON.parse(request.input.at(-1).output), {
      error:'invalid_tool_arguments', tool:bad.name, path:'$.items[0].verdict', received:'array'
    });
    return {status:'completed', output};
  };
  const enabled = new Set([read.name,bad.name,write.name]);
  await drive({input:[]}, create, send, enabled, validate);
  await drive({input:[]}, async request => {
    if (!request.input.length) return {status:'completed', output:[read,bad]};
    const [skipped,invalid] = request.input.slice(-2).map((x:any) => JSON.parse(x.output));
    assert.deepEqual(skipped,{error:'batch_not_executed'});
    assert.equal(invalid.path,'$.items[0].verdict');
    return {status:'completed',output:[]};
  }, send, enabled, validate);
  await assert.rejects(drive({input:[]}, create, send, enabled, validate), /invalid tool arguments.*cosens_recall_feedback.*verdict.*array/);
  assert.deepEqual(seen,[read.name]);
  assert.throws(() => validate(read.name,{uuid:'abc',private:'private'}), (e:Error) => !e.message.includes('private'));
});
