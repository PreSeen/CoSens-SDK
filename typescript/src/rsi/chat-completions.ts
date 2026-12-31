import { modelRoute, protocolRejected, type Protocol } from './api-mode.js';
import { USER_AGENT } from '../user-agent.js';
import { z } from 'zod';
import { ModelStatusError, readModelError } from './model-error.js';
import { fail, RSIError, type LocalConfig } from './models.js';
import { parseResponses, responsesRequest } from './responses.js';

const toolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.object({ name: z.string().min(1), arguments: z.string() }),
});
const assistantSchema = z.object({
  role: z.literal('assistant'),
  content: z.string().nullish(),
  tool_calls: z.array(toolCallSchema).nullish(),
  reasoning_content: z.string().nullish(),
});
const responseSchema = z.object({
  choices: z.tuple([
    z.object({ message: assistantSchema, finish_reason: z.string().nullish() }),
  ]),
});

export type Assistant = z.infer<typeof assistantSchema>;
export type Message =
  | Assistant
  | { role: 'system' | 'user'; content: string }
  | { role: 'tool'; tool_call_id: string; content: string };

export type FunctionDefinition = {
  name: string;
  description: string;
  parameters: object;
};

export interface Tool {
  definition: FunctionDefinition;
  invoke(args: unknown): unknown;
}

export function defineTool<S extends z.ZodType>(
  run: (args: z.output<S>) => unknown,
  {
    name,
    description,
    schema,
  }: { name: string; description: string; schema: S },
): Tool {
  return {
    definition: {
      name,
      description,
      parameters: z.toJSONSchema(schema, { io: 'input', reused: 'inline', cycles: 'throw' }),
    },
    invoke(args) {
      const parsed = schema.safeParse(args);
      if (parsed.success) return run(parsed.data);
      const fields = schema instanceof z.ZodObject ? Object.keys(schema.shape) : [];
      const invalid = fields.filter((field) => parsed.error.issues.some((issue) => issue.path[0] === field));
      const hint = invalid.length ? ' Correct these fields: ' + invalid.join(', ') + '.' : '';
      return 'Use JSON arguments matching the current ' + name + ' schema.' + hint;
    },
  };
}

export async function requestCompletion(
  config: LocalConfig['model'],
  headers: Record<string, string>,
  messages: Message[],
  tools: FunctionDefinition[],
  requireTool = false,
  onSelected?: (protocol: Protocol) => void,
): Promise<Assistant> {
  const { base, protocol, negotiate } = modelRoute(config.base_url, config.api_mode);
  const signal = AbortSignal.timeout(Math.ceil(config.timeout * 1000));
  let selected = protocol;
  let reply: Assistant;
  try {
    reply = await send(selected);
  } catch (error) {
    if (!negotiate || !(error instanceof ModelStatusError) ||
        !protocolRejected(error.status, error.upstream) ||
        messages.some(m => m.role === 'assistant' || m.role === 'tool')) throw error;
    selected = protocol === 'responses' ? 'chat_completions' : 'responses';
    reply = await send(selected);
  }
  if (negotiate) onSelected?.(selected);
  return reply;

  async function send(mode: Protocol) {
    const responses = mode === 'responses';
    const request = responses ? responsesRequest(base, config, messages, tools, requireTool) : {
      url: base.endsWith('/chat/completions') ? base : `${base}/chat/completions`,
      body: {
        model: config.model,
        ...(config.max_tokens === undefined ? {} : { max_tokens: config.max_tokens }),
        messages,
        tools: tools.map((definition) => ({ type: 'function', function: definition })),
        tool_choice: requireTool ? 'required' : 'auto',
      },
    };
    const requestHeaders = new Headers(headers);
    if (!requestHeaders.has('content-type')) requestHeaders.set('content-type', 'application/json');
    if (!requestHeaders.has('user-agent')) requestHeaders.set('user-agent', USER_AGENT);
    let response: Response;
    try {
      response = await fetch(request.url, {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(request.body),
        redirect: 'error',
        signal,
      });
    } catch {
      throw new RSIError(
        signal.aborted ? 'timeout' : 'model_unavailable',
        'Model request could not be completed',
      );
    }
    if (!response.ok) {
      throw new ModelStatusError(response.status, await readModelError(response, requestHeaders));
    }
    const raw = await response.json().catch(() => {
      if (signal.aborted) fail('timeout', 'Model response timed out');
      return fail('invalid_model_output', 'Model returned unreadable JSON');
    });
    if (responses) return parseResponses(raw);
    const parsed = responseSchema.safeParse(raw);
    if (!parsed.success)
      return fail('invalid_model_output', 'Invalid model response envelope');
    const { message, finish_reason } = parsed.data.choices[0];
    if (finish_reason === 'length' || finish_reason === 'content_filter')
      return fail(
        'invalid_model_output',
        'Model response ended before completion',
      );
    const ids = message.tool_calls?.map((call) => call.id) ?? [];
    if (new Set(ids).size !== ids.length)
      return fail(
        'invalid_model_output',
        'Model repeated tool call IDs in one response',
      );
    return message;
  }
}
