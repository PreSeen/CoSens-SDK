import { openAsBlob } from 'node:fs';
import { basename } from 'node:path';
import { rejectVirtualUser, selectedVirtualUser, type VirtualUserSelection } from './virtual-user.js';

const SERVICE_URL = 'https://rsi.cosens.ai/api/memory';
const FILE_SERVICE_URL = 'https://api.cosens.ai';

export interface MemoryEndpointOptions { baseUrl?: string; apiKey?: string }

export interface MemoryIngest extends MemoryEndpointOptions, VirtualUserSelection {
  content: string;
  requestKey: string;
  sourceKind?: string;
  durable?: boolean;
  sourceId?: string;
  expectedRevision?: number;
}
export interface RecalledExperiencePattern {
  type: 'experience_pattern';
  experience_id: string;
  revision: number;
  kind: 'failure_pattern' | 'success_pattern';
  status: 'addressed';
  situation: string;
  action: string;
  result?: string;
  root_cause: string;
  episode_uuids?: string[];
  entity_uuids?: string[];
  recipes?: { recipe_id: string; version_id: string }[];
  related_experience_ids?: string[];
}
export interface MemoryRecallResult extends Record<string, unknown> {
  experiences?: RecalledExperiencePattern[];
  items: Record<string, unknown>[];
}
export interface FileUpload extends MemoryEndpointOptions, VirtualUserSelection {
  /** Local file to send. */
  path: string;
  filename?: string;
  mimeType?: string;
  /** The file is a zip: store each file inside it instead of the archive. */
  unpack?: boolean;
}
export interface StoredFile extends Record<string, unknown> {
  file_id: string;
}
export interface UnpackedFiles extends Record<string, unknown> {
  files: StoredFile[];
  skipped: Record<string, unknown>[];
}
export interface EpisodeSource {
  label?: string;
  type?: string;
  id?: string;
  actor?: string;
  intent?: string;
  origin?: string;
  trace_id?: string;
  channel?: string;
  workspace_id?: string;
  extra?: Record<string, unknown>;
}
export interface DocumentUpload extends MemoryEndpointOptions, VirtualUserSelection {
  fileIds: string[];
  threadId?: string;
  source?: EpisodeSource;
  /** `personal` (default), `company` or `team:<team_id>`. */
  scope?: 'personal' | 'company' | `team:${string}`;
  mode?: 'auto' | 'event' | 'semantic' | 'graph';
  distill?: 'auto' | boolean;
  summary?: string;
  background?: string;
  createdAt?: string;
  waitSeconds?: number;
}
export interface DocumentUploadResult extends Record<string, unknown> {
  batch_id: string;
  files: Record<string, unknown>[];
  rejected: Record<string, unknown>[];
}
export interface DocumentBatch extends Record<string, unknown> {
  batch_id: string;
  status: string;
  files_total: number;
  files: Record<string, unknown>[];
}
export class MemoryError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    readonly requestId?: string,
    /** Structured error data from the service, e.g. `rejected` of a document upload. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'MemoryError';
  }
}

function boundedInteger(value: number, name: string, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new TypeError(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function pathPart(id: string) {
  if (typeof id !== 'string' || !id || id === '.' || id === '..')
    throw new TypeError('resource ID must be a nonempty safe path segment');
  return encodeURIComponent(id);
}

// Each call passes its whole options object as the Virtual User selection, so
// selectedVirtualUser sees (and rejects) any `virtual_user_id` key.

export function memoryRecall(options: MemoryEndpointOptions & VirtualUserSelection & {
  query: string;
  tokenBudget?: number;
}) {
  const { query, tokenBudget = 1000, baseUrl, apiKey } = options;
  return request<MemoryRecallResult>('POST', '/recall', {
    query,
    token_budget: boundedInteger(tokenBudget, 'tokenBudget', 1, 8000),
  }, options, { baseUrl, apiKey });
}

export function memoryExperienceSearch(options: MemoryEndpointOptions & VirtualUserSelection & {
  query: string;
  limit?: number;
}) {
  const { query, limit = 10, baseUrl, apiKey } = options;
  return request<MemoryRecallResult>('POST', '/experiences/search', {
    query,
    limit: boundedInteger(limit, 'limit', 1, 50),
  }, options, { baseUrl, apiKey });
}

export type EnvironmentConstraint = 'scripts_disabled' | 'strict_json' | 'package_read_only';

export interface RuleAttribution {
  rule_id: string;
  when?: string;
  do_not_apply_when?: string;
  instruction?: string;
  verdict: 'helpful' | 'harmful' | 'suspected_harmful' | 'neutral' | 'inconclusive';
  comparison_version_id?: string;
  score: number | null;
  comparison_score: number | null;
}

export type ExperiencePatternEvent = {
  published?: boolean;
  attribution?: RuleAttribution[];
  environment_constraints?: EnvironmentConstraint[];
  episode_uuids?: string[];
  event_id: string;
  expected_revision: number;
  kind: 'failure_pattern' | 'success_pattern';
  root_cause: string;
  source_ref: string;
  outcome: 'observed' | 'accepted' | 'rejected' | 'helpful' | 'harmful' | 'suspected_harmful';
  note?: string;
  merge_from?: { experience_id: string; revision: number }[];
} & ({ recipe_id: string; recipe_version_id: string } | { recipe_id?: never; recipe_version_id?: never });

export function memoryExperienceUpsert(options: MemoryEndpointOptions & VirtualUserSelection & {
  experienceId: string;
  situation: string;
  action: string;
  result?: string;
  pattern?: ExperiencePatternEvent;
}) {
  const { experienceId, situation, action, result, pattern, baseUrl, apiKey } = options;
  return request<{ experience_id: string; revision?: number }>('POST', '/experiences/upsert', {
    experience_id: experienceId, situation, action, result, pattern,
  }, options, { baseUrl, apiKey });
}

export interface ExperienceBatchItem {
  experience_id: string;
  situation: string;
  action: string;
  result?: string;
  pattern: ExperiencePatternEvent;
}

export function memoryExperienceBatch(options: MemoryEndpointOptions & VirtualUserSelection & {
  items: ExperienceBatchItem[];
  validateOnly?: boolean;
}) {
  const { items, validateOnly = false, baseUrl, apiKey } = options;
  if (!Array.isArray(items) || items.length < 1 || items.length > 6 || typeof validateOnly !== 'boolean')
    throw new TypeError('Expected 1–6 items and a boolean validateOnly');
  return request<{ items: { experience_id: string; revision: number }[] }>('POST', '/experiences/batch', {
    items, validate_only: validateOnly,
  }, options, { baseUrl, apiKey });
}

export function memoryIngest(options: MemoryIngest) {
  const {
    content,
    requestKey,
    sourceKind = 'decision',
    durable = true,
    sourceId,
    expectedRevision,
    baseUrl, apiKey,
  } = options;
  if (
    typeof requestKey !== 'string' ||
    !requestKey.trim() ||
    requestKey.length > 256 ||
    Array.from(requestKey).some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    throw new TypeError(
      'requestKey must be 1–256 characters without control characters',
    );
  if (
    sourceId !== undefined &&
    (typeof sourceId !== 'string' || !sourceId.trim())
  )
    throw new TypeError('sourceId must be a nonempty string');
  return request('POST', '/ingest', {
    content,
    request_key: requestKey,
    source_kind: sourceKind,
    durable,
    ...(sourceId === undefined ? {} : { source_id: sourceId }),
    ...(expectedRevision === undefined
      ? {}
      : {
          expected_revision: boundedInteger(
            expectedRevision,
            'expectedRevision',
            0,
            Number.MAX_SAFE_INTEGER,
          ),
        }),
  }, options, { baseUrl, apiKey });
}

/**
 * Stores a local file in the CoSens file service, the first step of a document
 * upload. `baseUrl` here is the file service address, not the Memory API URL.
 */
export function uploadFile(options: FileUpload & { unpack: true }): Promise<UnpackedFiles>;
export function uploadFile(options: FileUpload & { unpack?: false }): Promise<StoredFile>;
export function uploadFile(options: FileUpload): Promise<StoredFile | UnpackedFiles>;
export async function uploadFile(options: FileUpload): Promise<StoredFile | UnpackedFiles> {
  const { path, filename, mimeType, unpack = false, baseUrl, apiKey } = options;
  if (typeof unpack !== 'boolean') throw new TypeError('unpack must be a boolean');
  if (filename !== undefined && (typeof filename !== 'string' || !filename.trim()))
    throw new TypeError('filename must be a nonempty string');
  const form = new FormData();
  form.set('scopeType', 'personal');
  form.set('logicalBucket', 'memory-source');
  if (unpack) form.set('unpack', 'true');
  if (filename !== undefined) form.set('filename', filename);
  form.set(
    'file',
    await openAsBlob(path, mimeType === undefined ? undefined : { type: mimeType }),
    filename ?? basename(path),
  );
  const payload = await request<{ data?: StoredFile | UnpackedFiles }>(
    'POST', '/v1/files', form, options, { baseUrl, apiKey },
    { defaultUrl: FILE_SERVICE_URL, timeoutMs: 600_000 },
  );
  if (!payload?.data || typeof payload.data !== 'object')
    throw new MemoryError('CoSens file service returned an unexpected response');
  return payload.data;
}

/**
 * Ingests files stored with `uploadFile` as memory documents. Omitted options
 * take the service defaults: scope `personal`, mode `auto`, distill `auto`.
 *
 * An accepted file is not necessarily processed: an entry of `files` may report
 * `status: "failed"`, and it is confirmed searchable only when its `recall_ready`
 * is true. The service takes `waitSeconds` up to 3600, but a gateway ends a
 * request at its own time limit (at most 60 seconds on the default one), which
 * also covers accepting the files and loses the response and its `batch_id`.
 * Leave it 0 there unless a short wait is needed, and read the outcome later with
 * `getDocumentBatch` and the returned `batch_id`.
 *
 * When every file is rejected, `MemoryError.details.rejected` lists each one with
 * its `error` (`code`, `message`, `retryable`). When the request itself is
 * invalid, `MemoryError.details.errors` lists the refused fields.
 */
export function documentUpload(options: DocumentUpload) {
  const { fileIds, waitSeconds, baseUrl, apiKey } = options;
  if (!Array.isArray(fileIds) || !fileIds.length || !fileIds.every((id) => typeof id === 'string' && id))
    throw new TypeError('fileIds must be a nonempty array of file IDs');
  if (waitSeconds !== undefined) boundedInteger(waitSeconds, 'waitSeconds', 0, 3600);
  return request<DocumentUploadResult>('POST', '/document/upload', {
    file_ids: fileIds,
    thread_id: options.threadId,
    source: options.source,
    scope: options.scope,
    mode: options.mode,
    distill: options.distill,
    summary: options.summary,
    background: options.background,
    created_at: options.createdAt,
    wait_seconds: waitSeconds,
  }, options, { baseUrl, apiKey }, { timeoutMs: 120_000 + (waitSeconds ?? 0) * 1000 });
}

/** Reads the processing status of an upload batch and of each of its files. */
export function getDocumentBatch(batchId: string, options: MemoryEndpointOptions & VirtualUserSelection = {}) {
  const { baseUrl, apiKey } = options;
  return request<DocumentBatch>('GET', `/document/batches/${pathPart(batchId)}`, undefined, options, { baseUrl, apiKey });
}

export function getMemoryItems(options: MemoryEndpointOptions & VirtualUserSelection & { limit?: number } = {}) {
  const { limit = 200, baseUrl, apiKey } = options;
  return request(
    'GET',
    `/items?limit=${boundedInteger(limit, 'limit', 1, 500)}`,
    undefined, options, { baseUrl, apiKey },
  );
}

export function getMemoryJob(jobId: string, options: MemoryEndpointOptions & VirtualUserSelection = {}) {
  const { baseUrl, apiKey } = options;
  return request('GET', `/jobs/${pathPart(jobId)}`, undefined, options, { baseUrl, apiKey });
}

export function getMemoryExperience(
  experienceId: string,
  options: MemoryEndpointOptions & { revision?: number } & VirtualUserSelection = {},
) {
  rejectVirtualUser(options, 'experience details');
  const { revision, baseUrl, apiKey } = options;
  const suffix =
    revision === undefined
      ? ''
      : `?${new URLSearchParams({ revision: String(revision) })}`;
  return request('GET', `/experiences/${pathPart(experienceId)}${suffix}`, undefined, {}, { baseUrl, apiKey });
}

export function getMemory(options: MemoryEndpointOptions & VirtualUserSelection = {}) {
  rejectVirtualUser(options, 'memory overview');
  const { baseUrl, apiKey } = options;
  return request('GET', '', undefined, {}, { baseUrl, apiKey });
}

function serviceUrl(baseUrl: string): string {
  if (typeof baseUrl !== 'string' || /[\s\x00-\x1f\x7f\\]/.test(baseUrl))
    throw new TypeError('baseUrl must be an absolute HTTPS URL');
  const match = /^https:\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(baseUrl);
  if (!match || match[1].includes('@')) throw new TypeError('baseUrl must be an absolute HTTPS URL without credentials, query or fragment');
  let parsed: URL;
  try { parsed = new URL(baseUrl); } catch { throw new TypeError('Invalid baseUrl'); }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password)
    throw new TypeError('baseUrl must be an absolute HTTPS URL without credentials');
  for (const segment of (match[2] ?? '').split('/')) {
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

// Redacts the parsed strings: in serialized JSON an echoed key may be escaped and go unmatched.
function redactData(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactData(item, redact));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactData(item, redact)]));
  return value;
}

async function request<T = Record<string, unknown>>(
  method: 'GET' | 'POST',
  path: string,
  body?: object,
  selection: VirtualUserSelection = {},
  options: MemoryEndpointOptions = {},
  { defaultUrl = SERVICE_URL, timeoutMs = 30_000 }: { defaultUrl?: string; timeoutMs?: number } = {},
): Promise<T> {
  const virtualUserId = selectedVirtualUser(selection);
  if ((options.baseUrl === undefined) !== (options.apiKey === undefined))
    throw new TypeError('baseUrl and apiKey must be supplied together');
  const base = options.baseUrl === undefined ? defaultUrl : serviceUrl(options.baseUrl);
  const apiKey = options.baseUrl === undefined ? process.env.COSENS_API_KEY : options.apiKey;
  if (typeof apiKey !== 'string' || !apiKey || /[\s\x00-\x1f\x7f]/.test(apiKey))
    throw new TypeError('Set COSENS_API_KEY to the bare CoSens API key');
  const headers = new Headers({
    'X-Auth-Type': 'api_key',
    Authorization: `Bearer ${apiKey}`,
  });
  // fetch sets the multipart Content-Type, with its boundary, for a FormData body.
  const form = body instanceof FormData ? body : undefined;
  if (body !== undefined && !form) headers.set('Content-Type', 'application/json');
  if (options.baseUrl !== undefined) headers.set('X-CoSens-Auth-Type', 'api_key');
  if (virtualUserId !== undefined) headers.set('X-Virtual-User-Id', virtualUserId);
  const redact = (value: string) => value.split(apiKey).join('[REDACTED]');
  let response: Response;
  try {
    response = await fetch(base + path, {
      method,
      headers,
      body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new MemoryError('CoSens Memory request failed');
  }
  const header = response.headers.get('x-request-id');
  const requestId = header ? redact(header) : undefined;
  if (response.status >= 300 && response.status < 400)
    throw new MemoryError(
      'CoSens gateway redirects are not followed',
      response.status,
      undefined,
      requestId,
    );

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    const message = response.ok
      ? 'CoSens Memory returned invalid JSON'
      : response.statusText;
    throw new MemoryError(
      redact(message),
      response.status,
      undefined,
      requestId,
    );
  }
  if (!response.ok) {
    const errorPayload = payload as {
      error?: { message?: string; code?: string; details?: Record<string, unknown> };
      detail?: string | { message?: string; code?: string; details?: Record<string, unknown> };
      message?: string;
      error_code?: string;
    } | null;
    const detail = errorPayload?.detail;
    const message =
      errorPayload?.error?.message ??
      (typeof detail === 'string' ? detail : detail?.message) ??
      errorPayload?.message ??
      response.statusText;
    const code =
      errorPayload?.error?.code ??
      (typeof detail === 'string' ? undefined : detail?.code) ??
      errorPayload?.error_code;
    const details =
      errorPayload?.error?.details ??
      (Array.isArray(detail) ? { errors: detail } : typeof detail === 'string' ? undefined : detail?.details);
    throw new MemoryError(
      redact(String(message)),
      response.status,
      code == null ? undefined : redact(String(code)),
      requestId,
      details === undefined ? undefined : redactData(details, redact) as Record<string, unknown>,
    );
  }
  if (
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    !Object.hasOwn(payload, 'requestId')
  )
    Object.defineProperty(payload, 'requestId', {
      value: requestId,
      enumerable: false,
    });
  return payload as T;
}
