import { MemoryError } from '../memory.js';
import { RSIError } from './models.js';

export type ModelOutputReason =
  | 'unreadable_json' | 'invalid_envelope' | 'output_truncated' | 'content_filtered'
  | 'duplicate_tool_call_id' | 'empty_response' | 'invalid_structured_output'
  | 'incomplete_response' | 'refusal' | 'tool_limit';

const FINISH_REASONS = new Set(['stop', 'length', 'content_filter', 'tool_calls', 'function_call', 'error', 'insufficient_system_resource']);

export class ModelOutputError extends RSIError {
  readonly finish_reason?: string;

  constructor(readonly subreason: ModelOutputReason, message: string, finish?: unknown) {
    super('invalid_model_output', message);
    // Only provider enum values are safe. Never copy a raw message, body or tool ID.
    if (typeof finish === 'string' && FINISH_REASONS.has(finish)) this.finish_reason = finish;
  }
}

export class ModelToolLimitError extends ModelOutputError {
  constructor() {
    super('tool_limit', 'model tool loop reached its step limit');
  }
}

export interface UpstreamModelError {
  code?: string;
  type?: string;
  param?: string;
  request_id?: string;
}

export class ModelStatusError extends Error {
  constructor(
    readonly status: number,
    readonly upstream?: UpstreamModelError,
  ) {
    super('Model endpoint rejected the request');
  }
}

export function failureDetails(error: unknown, stage: string) {
  const status =
    error && typeof error === 'object' && 'status' in error
      ? error.status
      : undefined;
  const info = { stage, type: error instanceof Error ? error.name : 'Error' };
  if (error instanceof ModelOutputError) {
    return { ...info, code: error.code, subreason: error.subreason,
      ...(error.finish_reason && { finish_reason: error.finish_reason }) };
  }
  if (error instanceof MemoryError) {
    const id = error.requestId;
    return {
      ...info, code: status === 409 ? 'memory_conflict' : 'memory_request_failed',
      ...(typeof status === 'number' && { upstream_status: status }),
      ...(id && ERROR_TOKEN.test(id) && !CREDENTIAL_VALUE.test(id) && { upstream_error: { request_id: id } }),
    };
  }
  if (typeof status !== 'number')
    return {
      ...info,
      code: error instanceof RSIError ? error.code : 'execution_failed',
    };
  const code =
    status === 402
      ? 'model_payment_required'
      : status === 429
        ? 'model_rate_limited'
        : status >= 500
          ? 'model_unavailable'
          : 'model_request_rejected';
  return {
    ...info,
    code,
    upstream_status: status,
    ...(error instanceof ModelStatusError && error.upstream ? { upstream_error: error.upstream } : {}),
  };
}

const MAX_ERROR_BYTES = 8 * 1024;
const ERROR_TOKEN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/;
const PARAMETER_PATH = /^[A-Za-z_][A-Za-z0-9_.\[\]-]{0,95}$/;
const CREDENTIAL_HEADER = /authorization|cookie|(?:^|[-_])(?:key|token|secret|signature)(?:$|[-_])/i;
const CREDENTIAL_VALUE = /(?:^|[^A-Za-z0-9])(?:[rs]k[-_]|xai-|github_pat_|gh[pousr]_|hf_|xox[bpors]-|AIza|AKIA|ASIA|eyJ[A-Za-z0-9_-]*\.)[A-Za-z0-9_-]+/i;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readErrorBody(body: Response['body']): Promise<unknown> {
  if (!body || body.locked) return undefined;
  const reader = body.getReader();
  const data = new Uint8Array(MAX_ERROR_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(new TextDecoder().decode(data.subarray(0, size)));
      if (size + value.length > MAX_ERROR_BYTES) return undefined;
      data.set(value, size);
      size += value.length;
    }
  } catch {
    return undefined;
  } finally {
    // Diagnostics should not wait for the upstream to finish sending the body.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function readModelError(
  response: Response,
  requestHeaders: Headers,
): Promise<UpstreamModelError | undefined> {
  const secrets = [...requestHeaders.entries()]
    .filter(([name]) => CREDENTIAL_HEADER.test(name))
    .flatMap(([, value]) => [value, value.replace(/^(?:Bearer|Basic)\s+/i, '')])
    .filter(Boolean);
  const safe = (value: unknown, pattern: RegExp) =>
    typeof value === 'string' && pattern.test(value) && !CREDENTIAL_VALUE.test(value)
      && !secrets.some((secret) => value.includes(secret))
      ? value : undefined;
  const details: UpstreamModelError = {};
  const requestId = safe(response.headers.get('x-request-id') ?? response.headers.get('request-id'), ERROR_TOKEN);
  if (requestId) details.request_id = requestId;

  // Provider messages may quote confidential request input. Persist only machine fields.
  const body = await readErrorBody(response.body);
  if (isObject(body) && isObject(body.error)) {
    for (const field of ['code', 'type', 'param'] as const) {
      const value = safe(body.error[field], field === 'param' ? PARAMETER_PATH : ERROR_TOKEN);
      if (value) details[field] = value;
    }
  }
  return Object.keys(details).length ? details : undefined;
}
