export interface Turn { text: string | null; continuation: boolean }

export function parseTurn(request: Record<string, unknown>): Turn {
  const items = request.messages ?? request.input;
  if (typeof items === 'string') return { text: items, continuation: false };
  if (!Array.isArray(items) || !items.length) return { text: null, continuation: false };
  const last = items.at(-1);
  if (!last || typeof last !== 'object') return { text: null, continuation: false };
  if (last.role === 'tool' || last.type === 'function_call_output') return { text: null, continuation: true };
  if (last.role !== 'user') return { text: null, continuation: false };
  if (typeof last.content === 'string') return { text: last.content, continuation: false };
  if (Array.isArray(last.content)) {
    const text = last.content.filter((part: any) => part && ['text', 'input_text'].includes(part.type) && typeof part.text === 'string').map((part: any) => part.text).join('\n');
    return { text: text || null, continuation: false };
  }
  return { text: null, continuation: false };
}
