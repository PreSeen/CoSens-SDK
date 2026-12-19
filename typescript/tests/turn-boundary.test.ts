import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { parseTurn } from '../src/turn-boundary.js';

test('identifies new user input and tool continuations', () => {
  assert.deepEqual(parseTurn({ messages: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'done' }, { role: 'user', content: 'new' }] }), { text: 'new', continuation: false });
  assert.deepEqual(parseTurn({ messages: [{ role: 'tool', content: 'ok' }] }), { text: null, continuation: true });
  assert.deepEqual(parseTurn({ input: [{ type: 'function_call_output', output: 'ok' }] }), { text: null, continuation: true });
});
