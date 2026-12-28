// Memory client on fetch alone, for Node, browsers and edge runtimes. The Node
// entry point (memory.ts) adds uploads from local paths.
import { apiKey as validateKey, redactData } from './credentials.js';
import { sdkUserAgent } from './sdk-user-agent.js';
import { environmentValue, isBareCredential, serviceUrl, transportCode, utf8Length } from './service-url.js';
import { selectedVirtualUser, type VirtualUserSelection } from './virtual-user.js';

const SERVICE_URL = 'https://rsi.cosens.ai/api/memory';
const FILE_SERVICE_URL = 'https://api.cosens.ai';
// Local RSI account sessions use a different auth type from the public MCP OAuth option.
export const accountAccessToken = Symbol('CoSens account access token');

export interface MemoryEndpointOptions {
  baseUrl?: string;
  /** CoSens API key; without baseUrl it defaults to `COSENS_API_KEY` where the runtime has one. */
  apiKey?: string;
  /**
   * OAuth access token of a signed-in CoSens user, instead of an API key. It is
   * never read from the environment, and it works with or without baseUrl.
   */
  accessToken?: string;
  signal?: AbortSignal;
}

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
export interface FileUploadOptions extends MemoryEndpointOptions, VirtualUserSelection {
  /** Stored name; defaults to the name of the file. */
  filename?: string;
  mimeType?: string;
  /** The file is a zip: store each file inside it instead of the archive. */
  unpack?: boolean;
}
export interface FileUpload extends FileUploadOptions {
  /** The bytes to send. A Blob that is not a File needs `filename`. */
  file: Blob;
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
export interface DocumentUploadOptions extends MemoryEndpointOptions, VirtualUserSelection {
  fileIds?: string[];
  fileId?: string;
  fileBaseUrl?: string;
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
export interface DocumentUpload extends DocumentUploadOptions {
  /** Bytes to store with `uploadFile` first; a Blob that is not a File needs `filename`. */
  file?: Blob;
  filename?: string;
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
/** A file upload failed without a reliable storage result. */
export class UploadOutcomeError extends Error {
  readonly uploadStatus = 'unknown';
  constructor(cause: unknown) {
    super('File upload outcome is unknown', {cause});
    this.name = cause instanceof Error && cause.name === 'AbortError' ? 'AbortError' : 'UploadOutcomeError';
  }
}

/** A submission failure after the file was stored; its acceptance may be unknown. */
export class DocumentSubmissionError extends Error {
  readonly submissionStatus = 'unknown';
  constructor(readonly fileId: string, cause: unknown) {
    super('Document submission failed after the file was uploaded', {cause});
    this.name = 'DocumentSubmissionError';
  }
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
  const { query, tokenBudget = 1000 } = options;
  return request<MemoryRecallResult>('POST', '/recall', {
    query,
    token_budget: boundedInteger(tokenBudget, 'tokenBudget', 1, 8000),
  }, options, options);
}

export function memoryExperienceSearch(options: MemoryEndpointOptions & VirtualUserSelection & {
  query: string;
  limit?: number;
}) {
  const { query, limit = 10 } = options;
  return request<MemoryRecallResult>('POST', '/experiences/search', {
    query,
    limit: boundedInteger(limit, 'limit', 1, 50),
  }, options, options);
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
  const { experienceId, situation, action, result, pattern } = options;
  return request<{ experience_id: string; revision?: number }>('POST', '/experiences/upsert', {
    experience_id: experienceId, situation, action, result, pattern,
  }, options, options);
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
  const { items, validateOnly = false } = options;
  if (!Array.isArray(items) || items.length < 1 || items.length > 6 || typeof validateOnly !== 'boolean')
    throw new TypeError('Expected 1–6 items and a boolean validateOnly');
  return request<{ items: { experience_id: string; revision: number }[] }>('POST', '/experiences/batch', {
    items, validate_only: validateOnly,
  }, options, options);
}

function rejectIdentityOptions(options: object) {
  for (const key of ['user_id', 'userId', 'graph_id', 'graphId', 'graph_ids', 'graphIds'])
    if (Object.hasOwn(options, key)) throw new TypeError(`Unsupported identity option: ${key}`);
}
type AgentOptions = MemoryEndpointOptions & VirtualUserSelection;
export type RecallFeedbackItem = {recall_id: string; uuid: string; verdict: 'used' | 'not_relevant'};
export function agentMemoryRecall(options: AgentOptions & {query:string; threadId?:string; validAt?:string; sortBy?:'latest'|'earliest'|'relevance'; startTime?:string; endTime?:string; limit?:number; detailed?:boolean}) {
  rejectIdentityOptions(options);
  const {query,threadId,validAt,sortBy,startTime,endTime,limit,detailed} = options;
  return request('POST', '/sdk/memory_recall', {query,thread_id:threadId,valid_at:validAt,sort_by:sortBy,start_time:startTime,end_time:endTime,limit,detailed}, options, options);
}
export function memoryGet(options: AgentOptions & {uuid:string; objectType?:'entity'|'edge'|'episode'|'thread'|'community'|'document'; hops?:number; limit?:number}) {
  rejectIdentityOptions(options);
  const {uuid,objectType,hops,limit} = options;
  return request('POST', '/sdk/memory_get', {uuid,object_type:objectType,hops,limit}, options, options);
}
export function timelineGet(options: AgentOptions & {threadId:string; startTime?:string; endTime?:string; limit?:number; order?:'asc'|'desc'; includeSummary?:boolean; includeEpisodes?:boolean}) {
  rejectIdentityOptions(options);
  const {threadId,startTime,endTime,limit,order,includeSummary,includeEpisodes} = options;
  return request('POST', '/sdk/timeline_get', {thread_id:threadId,start_time:startTime,end_time:endTime,limit,order,include_summary:includeSummary,include_episodes:includeEpisodes}, options, options);
}
export function recallFeedback(options: AgentOptions & {items:RecallFeedbackItem[]}) {
  rejectIdentityOptions(options);
  return request('POST', '/sdk/recall_feedback', {items:options.items}, options, options);
}

export function memoryWrite(options: MemoryEndpointOptions & VirtualUserSelection & {data: string; createdAt?: string}) {
  if (typeof options.data !== 'string' || !options.data.trim() || utf8Length(options.data) > 30000) throw new TypeError('data must be nonempty and at most 30000 UTF-8 bytes');
  return request('POST', '/write', {data:options.data, ...(options.createdAt === undefined ? {} : {created_at:options.createdAt})}, options, options);
}
export function memoryDelete(options: MemoryEndpointOptions & VirtualUserSelection & {uuid: string; targetType: 'episode' | 'entity' | 'edge' | 'document'}) {
  if (typeof options.uuid !== 'string' || !options.uuid.trim()) throw new TypeError('uuid must be a nonempty string');
  if (!['episode','entity','edge','document'].includes(options.targetType)) throw new TypeError('invalid targetType');
  return request('POST', '/delete', {uuid:options.uuid, target_type:options.targetType}, options, options);
}

/** Reads the selected user's profile; private memories are excluded by default. */
export function userGet(options: MemoryEndpointOptions & VirtualUserSelection & {
  query?: string;
  includePrivate?: boolean;
} = {}) {
  const { query, includePrivate = false } = options;
  if (typeof includePrivate !== 'boolean') throw new TypeError('includePrivate must be a boolean');
  if (query !== undefined && (typeof query !== 'string' || !query.trim()))
    throw new TypeError('query must be a nonempty string');
  return request('POST', '/user/get', {
    include_private: includePrivate,
    ...(query === undefined ? {} : { query }),
  }, options, options);
}

export function memoryIngest(options: MemoryIngest) {
  const {
    content,
    requestKey,
    sourceKind = 'decision',
    durable = true,
    sourceId,
    expectedRevision,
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
  }, options, options);
}

/** Where the bytes of an upload come from; read only once the request is valid. */
export type UploadSource = () => Promise<{ blob: Blob; filename: string }>;

/** An upload source for a Blob; a Blob that is not a File needs a filename. */
export function blobSource(file: unknown, filename?: string, mimeType?: string): UploadSource {
  if (!(file instanceof Blob)) throw new TypeError('file must be a Blob');
  const own = (file as Partial<File>).name;
  const name = filename ?? (typeof own === 'string' && own ? own : undefined);
  if (name === undefined) throw new TypeError('filename is required for a Blob without a name');
  const blob = mimeType === undefined ? file : new Blob([file], { type: mimeType });
  return async () => ({ blob, filename: name });
}

/**
 * Stores a file in the CoSens file service, the first step of a document
 * upload. `baseUrl` here is the file service address, not the Memory API URL.
 */
export function uploadFile(options: FileUpload & { unpack: true }): Promise<UnpackedFiles>;
export function uploadFile(options: FileUpload & { unpack?: false }): Promise<StoredFile>;
export function uploadFile(options: FileUpload): Promise<StoredFile | UnpackedFiles>;
export async function uploadFile(options: FileUpload): Promise<StoredFile | UnpackedFiles> {
  return uploadFrom(blobSource(options.file, options.filename, options.mimeType), options);
}

/** Uploads the bytes of `source` with the checks and error reporting of uploadFile. */
export async function uploadFrom(source: UploadSource, options: FileUploadOptions): Promise<StoredFile | UnpackedFiles> {
  const { filename, unpack = false } = options;
  if (typeof unpack !== 'boolean') throw new TypeError('unpack must be a boolean');
  if (filename !== undefined && (typeof filename !== 'string' || !filename.trim()))
    throw new TypeError('filename must be a nonempty string');
  const form = new FormData();
  form.set('scopeType', 'personal');
  form.set('logicalBucket', 'memory-source');
  if (unpack) form.set('unpack', 'true');
  if (filename !== undefined) form.set('filename', filename);
  const { blob, filename: name } = await source();
  form.set('file', blob, name);
  let payload: { data?: StoredFile | UnpackedFiles };
  try {
    payload = await request<{ data?: StoredFile | UnpackedFiles }>(
      'POST', '/api/v1/files', form, options, options,
      { defaultUrl: FILE_SERVICE_URL, timeoutMs: 600_000 },
    );
    if (!payload?.data || typeof payload.data !== 'object' || (!unpack && (typeof payload.data.file_id !== 'string' || !payload.data.file_id)))
      throw new MemoryError('CoSens file service returned an unexpected response', undefined, 'invalid_response');
  } catch (error) {
    if (error instanceof MemoryError || (error instanceof Error && error.name === 'AbortError')) {
      if (Object.isExtensible(error)) {
        const rejected = error instanceof MemoryError && [400,401,403,404,405,413,415,422].includes(error.status ?? 0);
        Object.assign(error, {uploadStatus: rejected ? 'rejected' : 'unknown'});
        throw error;
      }
      throw new UploadOutcomeError(error);
    }
    throw error;
  }
  return payload.data!;
}

/**
 * Ingests files stored with `uploadFile` as memory documents. Omitted options
 * take the service defaults: scope `personal`, mode `auto`, distill `auto`.
 * With `file` it stores the bytes first, then submits the stored file.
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
export function documentUpload(options: DocumentUpload): Promise<DocumentUploadResult> {
  const { file, filename, ...rest } = options;
  return documentUploadFrom(rest, file === undefined ? undefined : blobSource(file, filename), 'file');
}

/** documentUpload with the bytes of `source`, named `label` in errors (`file`, or `path or file`). */
export function documentUploadFrom(
  options: DocumentUploadOptions, source: UploadSource | undefined, label: string,
): Promise<DocumentUploadResult> {
  const { waitSeconds, baseUrl, apiKey, accessToken } = options;
  if ([options.fileIds, options.fileId, source].filter(value => value !== undefined).length !== 1)
    throw new TypeError(`provide exactly one of fileIds, fileId, ${label}`);
  if (source !== undefined) {
    selectedVirtualUser(options);
    if (apiKey !== undefined && accessToken !== undefined) throw new TypeError('give apiKey or accessToken, not both');
    if (accessToken === undefined && (baseUrl === undefined) !== (apiKey === undefined)) throw new TypeError('baseUrl and apiKey must be supplied together');
    if (baseUrl !== undefined) serviceUrl(baseUrl);
    if (baseUrl !== undefined && options.fileBaseUrl === undefined) throw new TypeError('fileBaseUrl is required with a custom Memory baseUrl');
    if (options.fileBaseUrl !== undefined && apiKey === undefined && accessToken === undefined) throw new TypeError('apiKey or accessToken is required with fileBaseUrl');
  } else if (options.fileBaseUrl !== undefined) throw new TypeError(`fileBaseUrl requires ${label}`);
  if (waitSeconds !== undefined) boundedInteger(waitSeconds, 'waitSeconds', 0, 3600);
  if (source !== undefined) return uploadFrom(source, {
    virtualUserId: options.virtualUserId,
    baseUrl: options.fileBaseUrl,
    apiKey: options.fileBaseUrl === undefined ? undefined : apiKey,
    accessToken,
    signal: options.signal,
  }).then(async stored => {
    const fileId = (stored as StoredFile).file_id;
    try {
      return await documentUploadFrom({...options, fileBaseUrl: undefined, fileIds: [fileId]}, undefined, label);
    } catch (error) {
      // Keep the original error and its cause, including AbortError semantics.
      if (error instanceof Error && Object.isExtensible(error)) {
        Object.assign(error, {fileId, submissionStatus: 'unknown'});
        throw error;
      }
      throw new DocumentSubmissionError(fileId, error);
    }
  });
  const fileIds = options.fileId === undefined ? options.fileIds : [options.fileId];
  if (!Array.isArray(fileIds) || !fileIds.length || !fileIds.every((id) => typeof id === 'string' && id))
    throw new TypeError('fileIds must be a nonempty array of file IDs');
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
  }, options, options, { timeoutMs: 120_000 + (waitSeconds ?? 0) * 1000 });
}

/** Reads the processing status of an upload batch and of each of its files. */
export function getDocumentBatch(batchId: string, options: MemoryEndpointOptions & VirtualUserSelection = {}) {
  return request<DocumentBatch>('GET', `/document/batches/${pathPart(batchId)}`, undefined, options, options);
}

export function getMemoryItems(options: MemoryEndpointOptions & VirtualUserSelection & { limit?: number } = {}) {
  const { limit = 200 } = options;
  return request(
    'GET',
    `/items?limit=${boundedInteger(limit, 'limit', 1, 500)}`,
    undefined, options, options,
  );
}

export function getMemoryJob(jobId: string, options: MemoryEndpointOptions & VirtualUserSelection = {}) {
  return request('GET', `/jobs/${pathPart(jobId)}`, undefined, options, options);
}

export function getMemoryExperience(
  experienceId: string,
  options: MemoryEndpointOptions & { revision?: number } & VirtualUserSelection = {},
) {
  if (selectedVirtualUser(options) !== undefined)
    throw new MemoryError(
      'Virtual User selection is not supported for experience details',
      400,
      'VIRTUAL_USER_UNSUPPORTED_ROUTE',
    );
  const { revision } = options;
  const suffix =
    revision === undefined
      ? ''
      : `?${new URLSearchParams({ revision: String(revision) })}`;
  return request('GET', `/experiences/${pathPart(experienceId)}${suffix}`, undefined, {}, options);
}

export function getMemory(options: MemoryEndpointOptions & VirtualUserSelection = {}) {
  if (selectedVirtualUser(options) !== undefined)
    throw new MemoryError(
      'Virtual User selection is not supported for memory overview',
      400,
      'VIRTUAL_USER_UNSUPPORTED_ROUTE',
    );
  return request('GET', '', undefined, {}, options);
}

/** Resolve the service address and the matching authentication scheme together. */
function credential(options: MemoryEndpointOptions & { [accountAccessToken]?: string }, defaultUrl: string) {
  const login = options[accountAccessToken];
  if (login !== undefined) {
    if (!isBareCredential(login) || options.apiKey !== undefined || options.accessToken !== undefined)
      throw new TypeError('Expected only a bare account access token');
    return { base: serviceUrl(options.baseUrl ?? defaultUrl), secret: login, authType: 'access_token' };
  }
  if (options.apiKey !== undefined && options.accessToken !== undefined)
    throw new TypeError('give apiKey or accessToken, not both');
  if (options.accessToken !== undefined) {
    if (!isBareCredential(options.accessToken))
      throw new TypeError('accessToken must be a bare OAuth access token');
    const base = options.baseUrl === undefined ? defaultUrl : serviceUrl(options.baseUrl);
    return { base, secret: options.accessToken, authType: 'mcp_access_token' };
  }
  if ((options.baseUrl === undefined) !== (options.apiKey === undefined))
    throw new TypeError('baseUrl and apiKey must be supplied together');
  const base = options.baseUrl === undefined ? defaultUrl : serviceUrl(options.baseUrl);
  const apiKey = validateKey(options.baseUrl === undefined ? environmentValue('COSENS_API_KEY') : options.apiKey);
  return { base, secret: apiKey, authType: 'api_key' };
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
  const { base, secret, authType } = credential(options, defaultUrl);
  const headers = new Headers({
    'User-Agent': sdkUserAgent(),
    'X-Auth-Type': authType,
    Authorization: `Bearer ${secret}`,
  });
  // fetch sets the multipart Content-Type, with its boundary, for a FormData body.
  const form = body instanceof FormData ? body : undefined;
  if (body !== undefined && !form) headers.set('Content-Type', 'application/json');
  if (options.baseUrl !== undefined) headers.set('X-CoSens-Auth-Type', authType);
  if (virtualUserId !== undefined) headers.set('X-Virtual-User-Id', virtualUserId);
  const redact = (value: string) => value.split(secret).join('[REDACTED]');
  let response: Response;
  try {
    response = await fetch(base + path, {
      method,
      headers,
      body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
      redirect: 'manual',
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (options.signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
    const code = transportCode(error);
    throw new MemoryError(code === 'timeout' ? 'CoSens Memory request timed out' : 'CoSens Memory request failed', undefined, code);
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
      response.ok ? 'invalid_response' : undefined,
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
