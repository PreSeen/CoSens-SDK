import { z } from 'zod';
import type { UpstreamModelError } from './model-error.js';

export const ApiModeSchema = z.enum(['auto', 'responses', 'chat_completions']);
export type Protocol = Exclude<z.infer<typeof ApiModeSchema>, 'auto'>;

export function modelRoute(baseUrl = 'https://api.openai.com/v1', mode = 'auto') {
  const url = new URL(baseUrl);
  const base = baseUrl.replace(/\/+$/, '');
  const endpoint = base.endsWith('/responses') ? 'responses'
    : base.endsWith('/chat/completions') ? 'chat_completions' : undefined;
  if (endpoint && mode !== 'auto' && mode !== endpoint)
    throw new TypeError('api_mode conflicts with the model endpoint');
  const root = url.origin === 'https://api.openai.com' && url.pathname.replace(/\/+$/, '') === '';
  const protocol: Protocol = endpoint ?? (mode === 'responses' ||
    (mode === 'auto' && url.origin === 'https://api.openai.com') ? 'responses' : 'chat_completions');
  return { base: root ? base + '/v1' : base, protocol, negotiate: !endpoint && mode === 'auto' };
}

// Only machine-readable protocol refusals permit one alternate request.
export function protocolRejected(status: number, error?: UpstreamModelError) {
  if (![400, 404, 405, 422].includes(status) || !error) return false;
  return ['unsupported_endpoint', 'endpoint_not_supported', 'unsupported_protocol',
    'unsupported_tools', 'tool_calling_not_supported', 'function_calling_not_supported'].includes(error.code ?? '')
    || (error.code === 'unsupported_parameter' && error.param === 'tools');
}
