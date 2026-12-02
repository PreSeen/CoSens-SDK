import assert from 'node:assert/strict';
import { test } from 'node:test';

import { prepareRecipeExecution } from '../src/rsi/index.js';

const recipe = { description: 'For working drafts only', instructions: 'The working-draft procedure.' };

for (const status of ['applicable', 'out_of_scope', 'uncertain']) {
  test(`recipe execution context for ${status}`, async () => {
    const prepared = await prepareRecipeExecution({
      task: 'Prepare the audited handover.',
      recipe,
      review: async ({ messages, response_format }) => {
        assert.equal(messages[0].content.includes(recipe.instructions), false);
        assert.deepEqual(JSON.parse(messages[1].content), { task: 'Prepare the audited handover.', recipe });
        assert.equal(response_format.json_schema.strict, true);
        return JSON.stringify({ status, reason: 'Based on the requested deliverable' });
      },
    });
    assert.equal(prepared.status, status);
    if (status === 'applicable') {
      assert.equal(prepared.messages.length, 1);
      assert.equal(prepared.messages[0].role, 'user');
      assert.ok(prepared.messages[0].content.includes(recipe.instructions));
    } else {
      assert.deepEqual(prepared.messages, []);
    }
  });
}

test('recipe execution context rejects an invalid review', async () => {
  await assert.rejects(prepareRecipeExecution({
    task: 'Draft',
    recipe,
    review: async () => '{"status":"applicable","reason":" "}',
  }), /scope review/i);
});

test('recipe scope review supports a missing description', async () => {
  const result = await prepareRecipeExecution({
    task: 'Draft',
    recipe: { ...recipe, description: null },
    review: ({ messages }) => {
      assert.equal(JSON.parse(messages[1].content).recipe.description, '');
      return '{"status":"uncertain","reason":"Scope not established"}';
    },
  });
  assert.deepEqual(result.messages, []);
});
