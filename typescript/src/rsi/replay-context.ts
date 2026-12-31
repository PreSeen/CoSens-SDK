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

// Identify eligible source turns structurally. Never let the model supply
// replacement text or reference a reply, tool result or unfinished turn.
export function replayTurns(context: string, host: string): { index: number; text: string }[] {
  let decoded: unknown;
  try {
    decoded = JSON.parse(context);
  } catch {
    return [];
  }
  const parsed = ReplayContextSchema.safeParse(decoded);
  if (!parsed.success) return [];
  const { messages } = parsed.data;
  if (!completed(messages.at(-1))) return [];

  const turns: { index: number; text: string }[] = [];
  let current: number | undefined;
  let lastUser: number | undefined;
  let reply: Message | undefined;
  const seal = () => {
    if (current === undefined) return;
    const user = messages[current];
    const input = TaskInputTextSchema.safeParse(user.text);
    if (!completed(reply) || user.metadata?.[`${host}.client`] !== 'desktop' || !input.success) {
      turns.length = 0;
      lastUser = undefined;
      return;
    }
    const text = input.data.replace(/^\s*\/rsi\s+(?=\S)/iu, '');
    const marked = user.metadata[`${host}.intent`] === 'recipe-authoring';
    if (turns.at(-1)?.index !== current && !creationOnly(text, marked)) turns.push({ index: current, text });
  };
  for (const [index, message] of messages.entries()) {
    if (message.type === 'user' || message.type === 'idle') {
      seal();
      if (message.type === 'idle' && message.outcome != null && message.outcome !== 'succeeded') {
        turns.length = 0;
        lastUser = undefined;
      }
      current = message.type === 'user' ? index : undefined;
      if (current !== undefined) lastUser = current;
      reply = undefined;
    } else if (message.type === 'assistant') {
      reply = message;
    } else if (message.type === 'synthetic') {
      const source = message.metadata?.source;
      current = source === 'subagent' || source === 'experimental_image_generate' ? lastUser : undefined;
      if (current === undefined) {
        turns.length = 0;
        lastUser = undefined;
      }
      reply = undefined;
    }
  }
  if (current === undefined) return [];
  seal();
  return turns;
}

export function replayUserRequest(context: string, host: string, prior: number[] = []): string | undefined {
  const turns = replayTurns(context, host);
  const current = turns.pop();
  if (!current) return undefined;
  const selected = new Set(prior);
  const earlier = turns.filter(({ index }) => selected.has(index));
  if (earlier.length !== prior.length) return undefined;
  return [...earlier, current].map(({ text }) => text).join('\n\n');
}
