// Virtual User management in the CoSens account service, on fetch alone. The
// account service takes the OAuth access token of a signed-in user; it refuses
// API keys, so every call needs `accessToken`.
import { sdkUserAgent } from './sdk-user-agent.js';
import { isBareCredential, serviceUrl, transportCode } from './service-url.js';

const ACCOUNT_URL = 'https://api.cosens.ai';
const NAME_MAX = 160;
const TIMEOUT_MS = 30_000;

export interface VirtualUserOptions {
  /** OAuth access token of the signed-in account that owns the Virtual Users. */
  accessToken: string;
  /** Account service address (default https://api.cosens.ai). */
  baseUrl?: string;
  signal?: AbortSignal;
}

/** A Virtual User as the account service returns it. */
export interface VirtualUser extends Record<string, unknown> {
  vuId: string;
  name: string;
  ownerAccountId?: string | null;
  role?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export class VirtualUserError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = 'VirtualUserError';
  }
}

/** Creates a Virtual User owned by the signed-in account; its `vuId` selects it as `virtualUserId`. */
export async function createVirtualUser(options: VirtualUserOptions & { name: string }): Promise<VirtualUser> {
  const name = typeof options.name === 'string' ? options.name.trim() : '';
  // Count code points, as the service and the Python client do.
  if (!name || [...name].length > NAME_MAX)
    throw new TypeError(`name must be 1–${NAME_MAX} characters`);
  return request('POST', '/virtual-users', options, { name }).then(virtualUser);
}

/** Lists the Virtual Users the signed-in account owns or that are shared with it. */
export async function listVirtualUsers(options: VirtualUserOptions): Promise<VirtualUser[]> {
  return request('GET', '/virtual-users', options).then((data) => {
    if (!Array.isArray(data)) throw new VirtualUserError('CoSens account service returned an unexpected response', undefined, 'invalid_response');
    return data.map(virtualUser);
  });
}

/** Reads one Virtual User of the signed-in account. */
export async function getVirtualUser(virtualUserId: string, options: VirtualUserOptions): Promise<VirtualUser> {
  if (typeof virtualUserId !== 'string' || !virtualUserId || virtualUserId === '.' || virtualUserId === '..')
    throw new TypeError('virtualUserId must be a nonempty safe path segment');
  return request('GET', `/virtual-users/${encodeURIComponent(virtualUserId)}`, options).then(virtualUser);
}

function virtualUser(data: unknown): VirtualUser {
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof (data as VirtualUser).vuId !== 'string')
    throw new VirtualUserError('CoSens account service returned an unexpected response', undefined, 'invalid_response');
  return data as VirtualUser;
}

async function request(method: 'GET' | 'POST', path: string, options: VirtualUserOptions, body?: object): Promise<unknown> {
  if (!options || !isBareCredential(options.accessToken))
    throw new TypeError('accessToken must be a bare OAuth access token; the account service does not take API keys');
  const root = options.baseUrl === undefined ? ACCOUNT_URL : serviceUrl(options.baseUrl);
  const base = root.endsWith('/api/v1') ? root : root + '/api/v1';
  const token = options.accessToken;
  const redact = (value: string) => value.split(token).join('[REDACTED]');
  const headers = new Headers({
    'User-Agent': sdkUserAgent(),
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  });
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
  } catch (error) {
    if (options.signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
    const code = transportCode(error);
    throw new VirtualUserError(
      code === 'timeout' ? 'CoSens account service request timed out' : 'CoSens account service request failed',
      undefined, code,
    );
  }
  const header = response.headers.get('x-request-id');
  let requestId = header ? redact(header) : undefined;
  if (response.status >= 300 && response.status < 400)
    throw new VirtualUserError('CoSens redirects are not followed', response.status, undefined, requestId);
  let payload: { requestId?: unknown; data?: unknown; error?: { code?: unknown; message?: unknown } | null } | null;
  try {
    payload = await response.json();
  } catch {
    throw new VirtualUserError(
      redact(response.ok ? 'CoSens account service returned invalid JSON' : response.statusText),
      response.status, response.ok ? 'invalid_response' : undefined, requestId,
    );
  }
  if (typeof payload?.requestId === 'string' && payload.requestId) requestId ??= redact(payload.requestId);
  const error = payload?.error;
  if (!response.ok || (error !== null && error !== undefined)) {
    const code = error && typeof error === 'object' && error.code != null ? redact(String(error.code)) : undefined;
    const message = error && typeof error === 'object' && error.message != null
      ? String(error.message)
      : response.statusText || `CoSens account service returned HTTP ${response.status}`;
    throw new VirtualUserError(redact(message), response.status, code, requestId);
  }
  if (payload?.data === undefined || payload.data === null)
    throw new VirtualUserError('CoSens account service returned an unexpected response', response.status, 'invalid_response', requestId);
  return payload.data;
}
