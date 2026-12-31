import { z } from 'zod';

export const ApiModeSchema = z.enum(['responses', 'chat_completions']);

export function modelRoute(baseUrl = 'https://api.openai.com/v1', mode?: z.infer<typeof ApiModeSchema>) {
  const base = baseUrl.replace(/\/+$/, '');
  const endpoint = base.endsWith('/responses') ? 'responses'
    : base.endsWith('/chat/completions') ? 'chat_completions' : undefined;
  if (endpoint && mode && mode !== endpoint)
    throw new TypeError('api_mode conflicts with the model endpoint');
  const url = new URL(base);
  const root = url.origin === 'https://api.openai.com' && url.pathname === '/';
  return { base: root ? base + '/v1' : base, protocol: endpoint ?? mode ?? 'chat_completions' };
}
