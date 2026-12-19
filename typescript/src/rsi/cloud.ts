import { apiKey, redactData } from '../credentials.js';
import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { selectedVirtualUser, type VirtualUserSelection } from '../virtual-user.js';
import { USER_AGENT } from '../user-agent.js';
import {
  EvidenceCreatedAtSchema,
  RecipeReferenceSchema,
  RSIError,
  TASK_INPUT_FILENAME,
  TaskInputTextSchema,
  parseStoredRubrics,
  type Recipe,
  type RecipeReference,
  type RubricsContent,
} from './models.js';

const CLOUD_API_PATH = '/api/rsi';
const CLOUD_GATEWAYS = {
  CN: 'https://friday-rsi-cn.stardust-ai.com',
  'CN-dev': 'https://friday-memeory-dev.rosettalab.top',
  US: 'https://rsi.cosens.ai',
  'US-dev': 'https://rsi-dev.cosens.ai',
};
const REGION_ERROR = 'region must be CN, CN-dev, US or US-dev';
export const regionBaseUrl = z.enum(
  Object.keys(CLOUD_GATEWAYS) as (keyof typeof CLOUD_GATEWAYS)[],
  REGION_ERROR,
).transform((region) => CLOUD_GATEWAYS[region]);
const RECIPE_GATEWAY = Symbol('Recipe cloud gateway');
/** The CoSens gateway accepts request bodies up to 10 MiB. */
export const MAX_CLOUD_REQUEST_BYTES = 10 * 1024 * 1024;
export const MAX_RECIPE_ZIP_BYTES = 8 * 1024 * 1024;
export const DEFAULT_CLOUD_TIMEOUT_SECONDS = 60;

export type CloudOptions = {
  api_key?: string;
  region?: z.input<typeof regionBaseUrl>;
  /** Request timeout in seconds (default 60). */
  timeout?: number;
} & VirtualUserSelection;
export type RecipeUpsertOptions = {
  recipe_id?: string;
  idempotency_key?: string;
  rubrics?: RubricsContent;
};
type RecipeUploadFields = Omit<RecipeUpsertOptions, 'rubrics'> & { rubrics?: string };
export type RecipeUpsertResult = { recipe_id: string; recipe_version_id: string };

type BaseUrlOption = 'base_url' | 'config.rsi_base_url' | 'COSENS_RSI_BASE_URL';

export function configuredRsiBaseUrl(baseUrl?: string) {
  return baseUrl ?? (process.env.COSENS_RSI_BASE_URL || undefined);
}

function regionGateway(region: CloudOptions['region']) {
  if (region === undefined) return;
  const result = regionBaseUrl.safeParse(region);
  if (!result.success) throw new TypeError(REGION_ERROR);
  return result.data;
}

function cloudBase(address: string | undefined, optionName: BaseUrlOption = 'COSENS_RSI_BASE_URL') {
  if (address === undefined) {
    const options = {
      COSENS_RSI_BASE_URL: 'region or COSENS_RSI_BASE_URL',
      'config.rsi_base_url': 'config.rsi_base_url, region or COSENS_RSI_BASE_URL',
      base_url: 'base_url or COSENS_RSI_BASE_URL',
    };
    throw new TypeError(`set ${options[optionName]} to select the RSI gateway`);
  }
  const base = URL.parse(address);
  if (!base || !['http:', 'https:'].includes(base.protocol) || base.href !== base.origin + base.pathname)
    throw new TypeError(`${optionName} must be an HTTP(S) address without embedded credentials, query or fragment`);
  const path = base.pathname.replace(/\/+$/u, '');
  base.pathname = path.endsWith(CLOUD_API_PATH) ? path : path + CLOUD_API_PATH;
  return base.href;
}

export function recipeCloudDestination(
  options: VirtualUserSelection, sharedHeaders?: Headers, baseUrl?: string, optionName?: BaseUrlOption,
) {
  return {
    base_url: cloudBase(configuredRsiBaseUrl(baseUrl), optionName),
    virtual_user_id: selectedVirtualUser(options) ?? sharedHeaders?.get('X-Virtual-User-Id') ?? null,
  };
}

export type RecipeCloudDestination = ReturnType<typeof recipeCloudDestination>;

export function createRecipeCloudClient(
  destination: RecipeCloudDestination, options: CloudOptions, sharedHeaders?: Headers,
) {
  const internalOptions = { ...options, [RECIPE_GATEWAY]: destination.base_url };
  return new CloudClient(internalOptions, sharedHeaders);
}

export function matchesRecipeCloudDestination(recorded: RecipeCloudDestination, current: RecipeCloudDestination) {
  return recorded.base_url === current.base_url && recorded.virtual_user_id === current.virtual_user_id;
}

type EvidenceInput = {
  context_path?: string;
  created_at?: string;
  files: { path: string; role: string }[];
};

type Upload = {
  name: string;
  content: string;
  encoding: 'utf-8' | 'base64';
  role?: string;
  recipe_id?: string;
};

async function upload(
  path: string,
  extra: { role?: string; recipe_id?: string } = {},
): Promise<Upload> {
  const data = await readFile(path);
  let content: string;
  let encoding: 'utf-8' | 'base64';
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(data);
    encoding = 'utf-8';
  } catch {
    content = data.toString('base64');
    encoding = 'base64';
  }
  return { name: basename(path), content, encoding, ...extra };
}

/** Build the upload body; an append may omit context_path when the context is unchanged. */
async function evidenceBody(
  evidence: EvidenceInput,
  recipeReference?: RecipeReference,
  append = false,
) {
  if (!Array.isArray(evidence?.files) || (!append && !evidence.context_path))
    throw new TypeError('evidence needs context_path and files');
  if (!evidence.context_path && !evidence.files.length)
    throw new TypeError('evidence needs context_path or files');
  const createdAt = evidence.created_at;
  if (createdAt !== undefined && !EvidenceCreatedAtSchema.safeParse(createdAt).success)
    throw new TypeError('evidence.created_at must be an ISO 8601 date and time with a timezone');
  const reference = recipeReference === undefined ? undefined : RecipeReferenceSchema.parse(recipeReference);
  if (reference?.recipe_version_id !== undefined)
    throw new TypeError('recipe_reference.recipe_version_id requires local mode');
  const files = [];
  for (const file of evidence.files) {
    if (!file?.path || !file.role)
      throw new TypeError('each evidence file needs path and role');
    if (file.role === 'recipe')
      throw new TypeError(
        'supply the Recipe using execution_create.recipe_reference',
      );
    files.push(await upload(file.path, { role: file.role }));
  }
  if (reference) {
    const { path, recipe_id } = reference;
    files.push(await upload(path, { role: 'recipe', recipe_id }));
  }
  return {
    ...(evidence.context_path ? { context: await upload(evidence.context_path) } : {}),
    files,
    ...(createdAt === undefined ? {} : { created_at: createdAt }),
  };
}

function segment(value: string) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..')
    throw new TypeError('ID must be a nonempty string');
  return encodeURIComponent(value);
}

export async function openRecipeZip(path: string | URL) {
  let localPath: string;
  if (path instanceof URL || /^file:/i.test(path)) {
    const uri = new URL(path);
    if (uri.protocol !== 'file:' || (uri.hostname && uri.hostname !== 'localhost') || uri.search || uri.hash)
      throw new TypeError('Recipe file URI must refer to a local path');
    localPath = fileURLToPath(uri);
  } else {
    localPath = path;
  }
  const zip = await openAsBlob(localPath, { type: 'application/zip' });
  if (zip.size === 0 || zip.size > MAX_RECIPE_ZIP_BYTES)
    throw new TypeError('Recipe ZIP must be nonempty and at most 8 MiB');
  return { file: zip, filename: basename(localPath) };
}

export function serializeUploadRubrics(content: unknown): string {
  const parsed = parseStoredRubrics(content);
  return JSON.stringify({
    ...parsed,
    criteria: parsed.criteria.map(({ evidence: _evidence, ...criterion }) => criterion),
  });
}

export function validateRecipeUpsertOptions(options: RecipeUpsertOptions): RecipeUploadFields {
  const allowed = ['recipe_id', 'idempotency_key', 'rubrics'];
  if (Object.keys(options).some((key) => !allowed.includes(key)))
    throw new TypeError('cloud Recipe upload accepts only recipe_id, idempotency_key and rubrics options');
  const { recipe_id, idempotency_key, rubrics } = options;
  const identifier = /^[A-Za-z0-9_-]{1,64}$/;
  if (
    recipe_id !== undefined
    && (typeof recipe_id !== 'string' || !identifier.test(recipe_id))
  ) {
    throw new TypeError('recipe_id must contain 1–64 letters, digits, underscores or hyphens');
  }
  if (
    idempotency_key !== undefined
    && (typeof idempotency_key !== 'string'
      || !/^[\x20-\x7e]+$/.test(idempotency_key)
      || idempotency_key.trim() !== idempotency_key)
  ) {
    throw new TypeError('idempotency_key must be a nonempty HTTP header value');
  }
  return { ...options, rubrics: rubrics === undefined ? undefined : serializeUploadRubrics(rubrics) };
}

export function uploadRecipeZip(
  cloud: CloudClient,
  { file, filename }: { file: Blob; filename: string },
  { recipe_id, idempotency_key, rubrics }: RecipeUploadFields,
): Promise<RecipeUpsertResult> {
  const multipart = new FormData();
  multipart.set('file', file, filename);
  if (recipe_id !== undefined) multipart.set('recipe_id', recipe_id);
  if (rubrics !== undefined) multipart.set('rubrics', rubrics);
  return cloud.request('POST', '/recipes_upsert', { multipart, idempotency_key });
}

/** Cloud mode uploads the supplied evidence and optional Recipe reference to CoSens. */
export class CloudClient {
  readonly #base: string;
  readonly #headers: Headers;
  readonly #timeoutMs: number;

  constructor(options?: CloudOptions, sharedHeaders?: Headers);
  constructor(options: CloudOptions & { [RECIPE_GATEWAY]?: string } = {}, sharedHeaders?: Headers) {
    if ('base_url' in options)
      throw new TypeError('base_url has been removed from cloud options. Select a gateway with region.');
    this.#headers = new Headers(sharedHeaders);
    if (this.#headers.keys().next().done) {
      const key = apiKey(options.api_key ?? process.env.COSENS_API_KEY);
      this.#headers.set('Authorization', `Bearer ${key}`);
      this.#headers.set('X-Auth-Type', 'api_key');
    } else {
      const auth = this.#headers.get('Authorization');
      if (this.#headers.get('X-Auth-Type') === 'api_key' && auth && /^Bearer(?: |$)/i.test(auth))
        this.#headers.set('Authorization', 'Bearer ' + apiKey(auth.slice(7)));
    }
    for (const name of ['Content-Type', 'Content-Length', 'Transfer-Encoding', 'Idempotency-Key'])
      this.#headers.delete(name);
    if (!this.#headers.has('User-Agent')) this.#headers.set('User-Agent', USER_AGENT);
    const virtualUserId = selectedVirtualUser(options);
    if (virtualUserId !== undefined) this.#headers.set('X-Virtual-User-Id', virtualUserId);
    const timeout = options.timeout ?? DEFAULT_CLOUD_TIMEOUT_SECONDS;
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0)
      throw new TypeError('timeout must be a positive number of seconds');
    this.#timeoutMs = timeout * 1000;
    this.#base = options[RECIPE_GATEWAY] ?? cloudBase(regionGateway(options.region) ?? configuredRsiBaseUrl());
  }

  async request(
    method: string,
    path: string,
    {
      body, params, multipart, idempotency_key, binary, signal,
    }: {
      body?: unknown;
      params?: Record<string, string>;
      multipart?: FormData;
      idempotency_key?: string;
      binary?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<any> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const wireBytes = payload === undefined ? 0 : Buffer.byteLength(payload);
    if (wireBytes > MAX_CLOUD_REQUEST_BYTES)
      throw Object.assign(new TypeError(
        'upload exceeds the 10 MiB cloud request limit; send fewer or smaller files, or use local mode',
      ), { issues: [{ reason: 'request_too_large', actual: wireBytes, limit: MAX_CLOUD_REQUEST_BYTES }] });
    // Accept routes relative to the API and paths that carry the /api/rsi mount.
    const route = path.replace(/^\/api\/rsi(?=\/|$)/u, '');
    const url = new URL(this.#base + route);
    for (const [key, value] of Object.entries(params ?? {}))
      url.searchParams.set(key, value);
    const headers = new Headers(this.#headers);
    if (payload !== undefined) headers.set('Content-Type', 'application/json');
    if (idempotency_key !== undefined) headers.set('Idempotency-Key', idempotency_key);
    if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: multipart ?? payload,
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)]) : AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
      throw new RSIError(
        'service_unavailable',
        'CoSens RSI service could not be reached',
      );
    }
    if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
    if (response.ok && binary) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
      return bytes;
    }
    const answer = await response.json().catch(() => undefined);
    if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
    if (response.ok) return answer;
    const token = this.#headers.get('Authorization')?.trim().replace(/^\S+\s+/, '');
    const rawError = (answer as { error?: unknown } | undefined)?.error;
    const detail = (token ? redactData(rawError, text => text.split(token).join('[REDACTED]')) : rawError) as
      { code?: string; message?: string; issues?: unknown[] } | undefined;
    const code = detail?.code ?? `http_${response.status}`;
    const message =
      detail?.message ?? `CoSens RSI returned HTTP ${response.status}`;
    if (response.status === 422 && code === 'invalid_request') {
      const error = new TypeError(message);
      Object.defineProperty(error, 'status', { value: response.status });
      if (Array.isArray(detail?.issues)) Object.defineProperty(error, 'issues', { value: detail.issues });
      throw error;
    }
    throw new RSIError(code, message, response.status);
  }

  async execution_create(request: {
    evidence: EvidenceInput & { input_text?: string };
    idempotency_key: string;
    recipe_reference?: RecipeReference;
    clarification_mode?: 'required' | 'unattended';
  }, signal?: AbortSignal) {
    if (!request?.idempotency_key)
      throw new TypeError('idempotency_key must be a nonempty string');
    const clarificationMode = z.enum(['required', 'unattended']).default('required').parse(request.clarification_mode);
    const inputText = TaskInputTextSchema.optional().parse(request.evidence?.input_text);
    if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
    const evidence = await evidenceBody(request.evidence, request.recipe_reference);
    if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
    if (inputText !== undefined) {
      evidence.files.push({
        name: TASK_INPUT_FILENAME,
        content: inputText,
        encoding: 'utf-8',
        role: 'input',
      });
    }
    return this.request('POST', '/executions', {
      signal,
      body: {
        idempotency_key: request.idempotency_key,
        ...(clarificationMode === 'unattended' ? { clarification_mode: clarificationMode } : {}),
        ...evidence,
      },
    });
  }

  execution_get(id: string, signal?: AbortSignal) {
    return this.request('GET', `/executions/${segment(id)}`, {signal});
  }

  async execution_list(query?: { execution_ids: string[] }) {
    if (query && !query.execution_ids.length) return [];
    return this.request('GET', '/executions', {
      params: query ? { execution_ids: query.execution_ids.join(',') } : {},
    });
  }

  async execution_append_evidence(id: string, evidence: EvidenceInput) {
    if (Object.hasOwn(evidence ?? {}, 'input_text'))
      throw new TypeError('input_text requires execution_create');
    const body = await evidenceBody(evidence, undefined, true);
    return this.request('POST', `/executions/${segment(id)}/evidence`, {
      body,
    });
  }

  execution_cancel(id: string, signal?: AbortSignal) {
    return this.request('POST', `/executions/${segment(id)}/cancel`, {signal});
  }

  execution_clarification_answer(
    id: string,
    response: {
      question_id: string;
      question_revision: number;
      answer: string | string[];
    },
    signal?: AbortSignal,
  ) {
    return this.request('POST', `/executions/${segment(id)}/clarifications`, {
      body: response, signal,
    });
  }

  rubrics_get(recipeId: string, recipeVersionId: string) {
    return this.request('GET', `/recipes/${segment(recipeId)}/versions/${segment(recipeVersionId)}/rubrics`);
  }

  async recipe_list(query?: { recipe_ids: string[] }) {
    if (query && !query.recipe_ids.length) return [];
    const rows: (import('./public-client.js').RecipeListEntry & { status?: unknown })[] = await this.request('GET', '/recipes', {
      params: query ? { recipe_ids: query.recipe_ids.join(',') } : {},
    });
    return rows.map(({ status: _status, ...row }) => row);
  }

  async recipes_upsert(
    path: string | URL,
    options: RecipeUpsertOptions = {},
  ): Promise<RecipeUpsertResult> {
    const upload = validateRecipeUpsertOptions(options);
    return uploadRecipeZip(this, await openRecipeZip(path), upload);
  }

  recipe_get(id: string, version = 'active'): Promise<Recipe> {
    return this.request('GET', `/recipes/${segment(id)}`, {
      params: { version },
    });
  }

  async recipe_download(id: string, recipeVersionId: string): Promise<string> {
    const result = await this.request(
      'POST',
      `/recipes/${segment(id)}/versions/${segment(recipeVersionId)}/download-url`,
    );
    const address: string = typeof result?.url === 'string' ? result.url : '';
    const url = /^https?:\/\/[^/?#\\\s]+(?:[/?]|$)/iu.test(address)
      && !/[#\\\s]/u.test(address)
      ? URL.parse(address)
      : null;
    if (!url || url.username || url.password)
      throw new RSIError('invalid_response', 'CoSens returned an invalid Recipe download URL');
    return address;
  }

  recipe_test(request: {
    execution_id: string;
    recipe_id: string;
    version_id: string;
    rubrics_version_id: string;
  }) {
    const { execution_id, ...body } = request;
    return this.request(
      'POST',
      `/executions/${segment(execution_id)}/recipe-tests`,
      { body },
    );
  }

  recipe_version_set_archived(
    id: string,
    request: { version_id: string; archived: boolean },
  ) {
    return this.request(
      'PUT',
      `/recipes/${segment(id)}/versions/${segment(request.version_id)}/archived`,
      { body: { archived: request.archived } },
    );
  }
}
