/** A bare, printable ASCII key. Validate before constructing any HTTP headers. */
export function apiKey(value: string | undefined): string {
  const key = typeof value === 'string' ? value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '') : '';
  if (!key || /[^\x21-\x7e]/.test(key))
    throw new TypeError('Set COSENS_API_KEY to the bare CoSens API key');
  return key;
}

// Redacts the parsed strings: in serialized JSON an echoed key may be escaped and go unmatched.
export function redactData(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactData(item, redact));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactData(item, redact)]));
  return value;
}

export async function serviceFetch(url: string, options: RequestInit): Promise<Response> {
  try { return await fetch(url, options); }
  catch {
    checkCancellation(options.signal);
    throw new Error('CoSens service could not be reached');
  }
}

function checkCancellation(signal?: AbortSignal | null) {
  if (!signal?.aborted) return;
  if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError')
    throw new DOMException('CoSens request timed out', 'TimeoutError');
  throw new DOMException('CoSens request aborted', 'AbortError');
}

export async function serviceJson(response: Response, signal?: AbortSignal, allowInvalid = false) {
  let data;
  try { data = await response.json(); }
  catch {
    checkCancellation(signal);
    if (allowInvalid) return null;
    throw new Error('CoSens returned invalid JSON');
  }
  checkCancellation(signal);
  return data;
}
