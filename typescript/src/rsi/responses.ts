import { z } from 'zod';
import type { Assistant, FunctionDefinition, Message } from './chat-completions.js';
import type { LocalConfig } from './models.js';
import { ModelOutputError } from './model-error.js';

const outputItem = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('reasoning') }),
  z.looseObject({
    type: z.literal('message'),
    role: z.literal('assistant'),
    content: z.array(z.discriminatedUnion('type', [
      z.looseObject({ type: z.literal('output_text'), text: z.string() }),
      z.looseObject({ type: z.literal('refusal') }),
    ])),
  }),
  z.looseObject({
    type: z.literal('function_call'),
    call_id: z.string().min(1),
    name: z.string().min(1),
    arguments: z.string(),
  }),
]);
const responseSchema = z.object({
  status: z.string().nullish(),
  output: z.array(outputItem),
});

// Keep native items available for the next request without adding them to traces.
const nativeOutputs = new WeakMap<Assistant, z.infer<typeof outputItem>[]>();

export function usesResponses(model: string): boolean {
  return /^(?:[a-z0-9][a-z0-9_.-]*[/:])*gpt-6\.(?:[23]-(?:sol|astra)|3)(?:-\d{4}-\d{2}-\d{2})?$/iu.test(model);
}

function responsesInput(messages: Message[]): Record<string, unknown>[] {
  return messages.flatMap<Record<string, unknown>>((message) => {
    if (message.role === 'tool') {
      return [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content }];
    }
    if (message.role !== 'assistant') return [message];

    const items = nativeOutputs.get(message);
    if (items) return items;
    return [
      ...(message.content ? [{ role: 'assistant', content: message.content }] : []),
      ...(message.tool_calls ?? []).map(({ id, function: call }) => ({
        type: 'function_call', call_id: id, name: call.name, arguments: call.arguments,
      })),
    ];
  });
}

export function responsesRequest(
  base: string,
  config: LocalConfig['model'],
  messages: Message[],
  tools: FunctionDefinition[],
  requireTool = false,
) {
  return {
    url: base.endsWith('/responses') ? base : `${base}/responses`,
    body: {
      model: config.model,
      ...(config.max_tokens === undefined ? {} : { max_output_tokens: config.max_tokens }),
      input: responsesInput(messages),
      tools: tools.map((definition) => ({ type: 'function', ...definition, strict: false })),
      tool_choice: requireTool ? 'required' : 'auto',
      store: false,
      include: ['reasoning.encrypted_content'],
    },
  };
}

export function parseResponses(raw: unknown): Assistant {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) throw new ModelOutputError('invalid_envelope', 'Invalid model response envelope');
  const { status, output } = parsed.data;
  if (status != null && status !== 'completed')
    throw new ModelOutputError('incomplete_response', 'Model response ended before completion');

  const texts: string[] = [];
  const calls: NonNullable<Assistant['tool_calls']> = [];
  for (const item of output) {
    if (item.type === 'function_call') {
      calls.push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      });
    } else if (item.type === 'message') {
      for (const part of item.content) {
        if (part.type === 'refusal') throw new ModelOutputError('refusal', 'Model refused the request');
        texts.push(part.text);
      }
    }
  }
  if (new Set(calls.map((call) => call.id)).size !== calls.length)
    throw new ModelOutputError('duplicate_tool_call_id', 'Model repeated tool call IDs in one response');

  const content = texts.join('');
  if (!content && !calls.length)
    throw new ModelOutputError('empty_response', 'Model response contained no text or tool calls');
  const reply: Assistant = { role: 'assistant', content: content || null, tool_calls: calls.length ? calls : undefined };
  nativeOutputs.set(reply, output);
  return reply;
}
