import { z } from 'zod';
import { TaskInputTextSchema } from './models.js';

const ReplayContextSchema = z.object({
  version: z.literal(1),
  feedback: z.string(),
  messages: z.array(z.object({
    type: z.string(),
    text: z.unknown().optional(),
    finish: z.unknown().optional(),
    outcome: z.unknown().optional(),
    time: z.unknown().optional(),
    error: z.unknown().optional(),
    metadata: z.record(z.string(), z.unknown()).nullish(),
  })),
});
const CompletedReplyTime = z.object({ completed: z.number().positive() });

type Message = z.infer<typeof ReplayContextSchema>['messages'][number];

function completed(reply: Message | undefined) {
  return reply?.type === 'assistant' && reply.finish === 'stop' &&
    !reply.error && CompletedReplyTime.safeParse(reply.time).success;
}

// Match the entire command. A mention of Recipe inside a task, or any attached
// instructions/data after the command, must not discard the user's actual input.
function creationOnly(text: string, marked: boolean) {
  const command = text.trim();
  if (/^\/rsi[。.!！?？]*$/iu.test(command)) return true;
  if (/^(?:please\s+)?(?:create|make|generate|save)\s+(?:a\s+|this\s+)?recipe(?:\s+please)?[.!?]*$/iu.test(command))
    return true;

  const compact = command.replace(/\s+/gu, '');
  if (marked && /^(?:确认|确定|创建|生成|确认创建|确认生成)[。.!！?？]*$/u.test(compact)) return true;
  const action = compact
    .replace(/^请?(?:麻烦你?)?(?:帮我|给我|为我)?/u, '')
    .replace(/^(?:把|将)?(?:以上|上面|刚才|这个|这次|这段|本次)的?(?:对话|任务|内容|流程|操作)?/u, '');
  return /^(?:生成|创建|制作|保存|整理|提炼|总结|做|转)(?:一下|成|为)?(?:一?个|一份)?(?:recipe|配方)(?:吧|一下|好吗|可以吗)?[。.!！?？]*$/iu.test(action);
}

/** Read the user turn paired with the final completed reply in a sealed host transcript. */
export function replayUserRequest(context: string, host: string): string | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(context);
  } catch {
    return undefined;
  }
  const parsed = ReplayContextSchema.safeParse(decoded);
  if (!parsed.success) return undefined;

  const { messages } = parsed.data;
  if (!completed(messages.at(-1))) return undefined;

  let user: Message | undefined;
  let lastUser: Message | undefined;
  let reply: Message | undefined;
  let previous: string | undefined;
  const intent = `${host}.intent`;
  const request = (): string | undefined => {
    if (!user || !completed(reply) || user.metadata?.[`${host}.client`] !== 'desktop') return undefined;
    const marked = user.metadata[intent] === 'recipe-authoring';
    const input = TaskInputTextSchema.safeParse(user.text);
    if (!input.success) return undefined;
    const text = input.data.replace(/^\s*\/rsi\s+(?=\S)/iu, '');
    return creationOnly(text, marked) ? previous : text;
  };

  for (const message of messages) {
    if (message.type === 'user' || message.type === 'idle') {
      // Seal on idle or the next user turn. Only a pure creation command
      // inherits the preceding task. A failed or unknown turn breaks the chain.
      if (user) previous = request();
      if (message.type === 'idle' && message.outcome != null && message.outcome !== 'succeeded') {
        previous = undefined;
        lastUser = undefined;
      }
      user = message.type === 'user' ? message : undefined;
      if (user) lastUser = user;
      reply = undefined;
    } else if (message.type === 'assistant') {
      reply = message;
    } else if (message.type === 'synthetic') {
      const source = message.metadata?.source;
      user = source === 'subagent' || source === 'experimental_image_generate' ? lastUser : undefined;
      if (!user) {
        previous = undefined;
        lastUser = undefined;
      }
      reply = undefined;
    }
  }
  return request();
}
