import { z } from 'zod';

export const ApiModeSchema = z.enum(['responses', 'chat_completions']);

// Compare version components as integers so 6.10 sorts after 6.2.
function defaultMode(model: string) {
  const version = /^(?:[a-z0-9][a-z0-9_.-]*[/:])*gpt-([1-9]\d{0,8})(?:\.(\d{1,9}))?(?:-[a-z0-9][a-z0-9_.-]*)?$/i.exec(model);
  if (version) {
    const major = Number(version[1]);
    if (major > 6 || (major === 6 && Number(version[2] ?? 0) >= 2)) return 'responses';
  }
  return 'chat_completions';
}

export function modelRoute(baseUrl = 'https://api.openai.com/v1', mode?: z.infer<typeof ApiModeSchema>, model = '') {
  const base = baseUrl.replace(/\/+$/, '');
  const endpoint = base.endsWith('/responses') ? 'responses'
    : base.endsWith('/chat/completions') ? 'chat_completions' : undefined;
  if (endpoint && mode && mode !== endpoint)
    throw new TypeError('api_mode conflicts with the model endpoint');
  const url = new URL(base);
  const root = url.origin === 'https://api.openai.com' && url.pathname === '/';
  return { base: root ? base + '/v1' : base, protocol: endpoint ?? mode ?? defaultMode(model) };
}
