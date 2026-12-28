import { createHash } from 'node:crypto';
import { isBareCredential } from '../service-url.js';
import { selectedVirtualUser } from '../virtual-user.js';
import { fail } from './models.js';

const prefix = 'RSI_MODEL_HEADERS_';
const loginPrefix = prefix + 'LOGIN_';

// Only the explicit account identity may follow a local job to the regional Memory gateway.
function memoryLogin(headers?: Headers) {
  if (headers?.get('x-auth-type') !== 'access_token') return;
  const token = /^Bearer ([^,]+)$/i.exec(headers.get('authorization') ?? '')?.[1];
  if (!isBareCredential(token)) return fail('invalid_argument', 'Expected a Bearer token for account authentication');
  const virtualUserId = selectedVirtualUser({ virtualUserId: headers.get('x-virtual-user-id') ?? undefined });
  return { token, virtualUserId };
}

export const credentialScopeId = (scope: string) =>
  createHash('sha256').update(scope).digest('hex');

export function bindModelHeaders(
  baseUrl: string | undefined,
  model: string,
  headers: Record<string, string>,
  scope?: string,
  accountHeaders?: Headers,
) {
  let entries: [string, string][];
  try {
    entries = [...new Headers(headers).entries()];
  } catch {
    return fail('invalid_argument', 'Invalid model request headers');
  }
  // Clients can share a model key and queue while using different Memory accounts.
  const login = memoryLogin(accountHeaders);
  const identity = JSON.stringify([
    baseUrl?.replace(/\/+$/, ''), model, entries,
    ...(scope === undefined ? [] : [scope]),
    ...(login ? [login] : []),
  ]);
  const name = (login ? loginPrefix : prefix) + createHash('sha256').update(identity).digest('hex');
  return {
    name, value: JSON.stringify(Object.fromEntries(entries)),
    ...(login && { memory: JSON.stringify(login) }),
  };
}

export function workerMemoryLogin(name: string) {
  if (!name.startsWith(loginPrefix)) return;
  const value = process.env[name + '_MEMORY'];
  // An execution pinned to a login must never fall back to the environment API key.
  const login: { token?: unknown; virtualUserId?: string } | undefined = value ? JSON.parse(value) : undefined;
  if (!isBareCredential(login?.token))
    return fail('invalid_state', 'Memory account credentials are unavailable for this execution');
  return { token: login.token, virtualUserId: selectedVirtualUser(login) };
}

export function isHeaderBinding(name: string) {
  return name.startsWith(prefix);
}

export function modelHeaders(name: string): Record<string, string> {
  const value = process.env[name];
  if (!value) return fail('invalid_state', 'Model headers are unavailable for this execution');
  return isHeaderBinding(name)
    ? JSON.parse(value)
    : { authorization: `Bearer ${value}` };
}
