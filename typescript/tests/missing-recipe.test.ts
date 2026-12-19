import {test} from 'node:test';
import assert from 'node:assert/strict';
import {dispatch} from '../src/tools.js';

test('missing recipe is reported to the agent', async t => {
  let status = 404;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, {status}));
  const scope = {region:'US', memory:false, recipes:true,
    pendingRecipe:{id:'old', text:'old', versionId:'old'}};
  const read = () => dispatch('cosens_recipe_get', {recipe_id:'missing'}, scope, 'test');
  assert.equal((await read()).error, 'recipe_not_found');
  assert.equal(scope.pendingRecipe, undefined);
  status = 500;
  await assert.rejects(read(), /500/);
});
