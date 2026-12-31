// Cloud RSI client on fetch alone, shared by the Node client (cloud.ts) and the
// web client (web-cloud.ts).
import { z } from 'zod';
import { selectedVirtualUser, type VirtualUserSelection } from '../virtual-user.js';
import { apiKey, redactData } from '../credentials.js';
import { sdkUserAgent } from '../sdk-user-agent.js';
import { environmentValue, isBareCredential, transportCode, utf8Length } from '../service-url.js';
import {
  RSIError,
  parseStoredRubrics,
  type Recipe,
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
export const RECIPE_GATEWAY = Symbol('Recipe cloud gateway');
/** The CoSens gateway accepts request bodies up to 10 MiB. */
export const MAX_CLOUD_REQUEST_BYTES = 10 * 1024 * 1024;
export const MAX_RECIPE_ZIP_BYTES = 8 * 1024 * 1024;
export const DEFAULT_CLOUD_TIMEOUT_SECONDS = 60;

export type CloudOptions = {
  api_key?: string;
  /** OAuth access token of a signed-in CoSens user, instead of an API key; never read from the environment. */
  access_token?: string;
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

export type BaseUrlOption = 'base_url' | 'config.rsi_base_url' | 'COSENS_RSI_BASE_URL';

export function configuredRsiBaseUrl(baseUrl?: string) {
  return baseUrl ?? (environmentValue('COSENS_RSI_BASE_URL') || undefined);
}

function regionGateway(region: CloudOptions['region']) {
  if (region === undefined) return;
  const result = regionBaseUrl.safeParse(region);
  if (!result.success) throw new TypeError(REGION_ERROR);
  return result.data;
}

export function cloudBase(address: string | undefined, optionName: BaseUrlOption = 'COSENS_RSI_BASE_URL') {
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

export function segment(value: string) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..')
    throw new TypeError('ID must be a nonempty string');
  return encodeURIComponent(value);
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
  cloud: CloudClientBase,
  { file, filename }: { file: Blob; filename: string },
  { recipe_id, idempotency_key, rubrics }: RecipeUploadFields,
): Promise<RecipeUpsertResult> {
  const multipart = new FormData();
  multipart.set('file', file, filename);
  if (recipe_id !== undefined) multipart.set('recipe_id', recipe_id);
  if (rubrics !== undefined) multipart.set('rubrics', rubrics);
  return cloud.request('POST', '/recipes_upsert', { multipart, idempotency_key });
}

/**
 * The cloud RSI client without material uploads, on fetch alone. The Node and
 * web clients add execution_create, execution_append_evidence and recipes_upsert.
 */
export class CloudClientBase {
  readonly #base: string;
  readonly #headers: Headers;
  readonly #timeoutMs: number;

  constructor(options?: CloudOptions, sharedHeaders?: Headers);
  constructor(options: CloudOptions & { [RECIPE_GATEWAY]?: string } = {}, sharedHeaders?: Headers) {
    if ('base_url' in options)
      throw new TypeError('base_url has been removed from cloud options. Select a gateway with region.');
    this.#headers = new Headers(sharedHeaders);
    if (this.#headers.keys().next().done) {
      if (options.api_key !== undefined && options.access_token !== undefined)
        throw new TypeError('give api_key or access_token, not both');
      if (options.access_token !== undefined) {
        if (!isBareCredential(options.access_token))
          throw new TypeError('access_token must be a bare OAuth access token');
        this.#headers.set('Authorization', `Bearer ${options.access_token}`);
        this.#headers.set('X-Auth-Type', 'mcp_access_token');
      } else {
        const key = apiKey(options.api_key ?? environmentValue('COSENS_API_KEY'));
        this.#headers.set('Authorization', `Bearer ${key}`);
        this.#headers.set('X-Auth-Type', 'api_key');
      }
    } else {
      const auth = this.#headers.get('Authorization');
      if (this.#headers.get('X-Auth-Type') === 'api_key' && auth && /^Bearer(?: |$)/i.test(auth))
        this.#headers.set('Authorization', 'Bearer ' + apiKey(auth.slice(7)));
    }
    for (const name of ['Content-Type', 'Content-Length', 'Transfer-Encoding', 'Idempotency-Key'])
      this.#headers.delete(name);
    if (!this.#headers.has('User-Agent')) this.#headers.set('User-Agent', sdkUserAgent());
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
    const wireBytes = payload === undefined ? 0 : utf8Length(payload);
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
        // Cloudflare Workers refuse redirect: 'error'; a redirect answer is refused below instead.
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)]) : AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
      if (transportCode(error) === 'timeout')
        throw new RSIError('timeout', 'CoSens RSI request timed out');
      throw new RSIError(
        'service_unavailable',
        'CoSens RSI service could not be reached',
      );
    }
    if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
    // A browser reports a manual redirect as an opaque response with status 0.
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      throw new RSIError('redirect_not_followed', 'CoSens RSI redirects are not followed', response.status || undefined);
    }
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

  execution_get(id: string, signal?: AbortSignal) {
    return this.request('GET', `/executions/${segment(id)}`, {signal});
  }

  async execution_list(query?: { execution_ids: string[] }) {
    if (query && !query.execution_ids.length) return [];
    return this.request('GET', '/executions', {
      params: query ? { execution_ids: query.execution_ids.join(',') } : {},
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
    if (!Array.isArray(rows)) throw new RSIError('invalid_response', 'CoSens RSI returned an invalid Recipe list');
    return rows.map(({ status: _status, ...row }) => row);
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

  recipe_set_archived(id: string, request: { archived: boolean }) {
    return this.request('PUT', `/recipes/${segment(id)}/archived`, {
      body: { archived: request.archived },
    });
  }
}
