const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Validates a service address: absolute HTTPS (plain HTTP only on this
 * machine: localhost, 127.0.0.1 or [::1]), no credentials, query, fragment or
 * path traversal.
 */
export function serviceUrl(baseUrl: string): string {
  if (typeof baseUrl !== 'string' || /[\s\x00-\x1f\x7f\\]/.test(baseUrl))
    throw new TypeError('baseUrl must be an absolute HTTPS URL');
  const match = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(baseUrl);
  if (!match || match[2].includes('@')) throw new TypeError('baseUrl must be an absolute HTTPS URL without credentials, query or fragment');
  let parsed: URL;
  try { parsed = new URL(baseUrl); } catch { throw new TypeError('Invalid baseUrl'); }
  const secure = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname));
  if (!secure || !parsed.hostname || parsed.username || parsed.password)
    throw new TypeError('baseUrl must be an absolute HTTPS URL without credentials (plain HTTP only for localhost)');
  for (const segment of (match[3] ?? '').split('/')) {
    let decoded = segment;
    try {
      for (let i = 0; i < 5; i++) {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      }
    } catch { throw new TypeError('Invalid baseUrl path'); }
    if (decoded === '.' || decoded === '..' || /[\/\\%\s\x00-\x1f\x7f]/.test(decoded))
      throw new TypeError('baseUrl path must not contain traversal or encoded separators');
  }
  return baseUrl.replace(/\/+$/, '');
}

/** True for a nonempty printable-ASCII value, safe to send as a bearer credential. */
export function isBareCredential(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]+$/.test(value);
}

/** The code of a failed fetch: `timeout` when the SDK's time limit ran out, else `network_error`. */
export function transportCode(error: unknown): 'timeout' | 'network_error' {
  return (error as { name?: unknown } | null)?.name === 'TimeoutError' ? 'timeout' : 'network_error';
}

/** Reads an environment variable where the runtime has one (Node); undefined elsewhere. */
export function environmentValue(name: string): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.[name];
}

const encoder = new TextEncoder();

/** Number of UTF-8 bytes in a string. */
export function utf8Length(value: string): number {
  return encoder.encode(value).length;
}
