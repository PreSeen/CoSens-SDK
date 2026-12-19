import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { selectedVirtualUser, type VirtualUserSelection } from '../virtual-user.js';
import '../user-agent.js';
import {
  EvidenceCreatedAtSchema,
  EpisodeUUIDsSchema,
  RecipeReferenceSchema,
  TASK_INPUT_FILENAME,
  TaskInputTextSchema,
  type RecipeReference,
} from './models.js';
import {
  CloudClientBase,
  MAX_RECIPE_ZIP_BYTES,
  RECIPE_GATEWAY,
  cloudBase,
  segment,
  configuredRsiBaseUrl,
  uploadRecipeZip,
  validateRecipeUpsertOptions,
  type BaseUrlOption,
  type CloudOptions,
  type RecipeUpsertOptions,
  type RecipeUpsertResult,
} from './cloud-core.js';

export {
  CloudClientBase,
  DEFAULT_CLOUD_TIMEOUT_SECONDS,
  MAX_CLOUD_REQUEST_BYTES,
  MAX_RECIPE_ZIP_BYTES,
  configuredRsiBaseUrl,
  regionBaseUrl,
  serializeUploadRubrics,
  uploadRecipeZip,
  validateRecipeUpsertOptions,
} from './cloud-core.js';
export type { CloudOptions, RecipeUpsertOptions, RecipeUpsertResult } from './cloud-core.js';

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
  files: { path: string; role: string; verify_json_as?: string }[];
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
  extra: { role?: string; recipe_id?: string; verify_json_as?: string } = {},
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
    files.push(await upload(file.path, { role: file.role, verify_json_as: file.verify_json_as }));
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

/** Cloud mode uploads the supplied evidence and optional Recipe reference to CoSens. */
export class CloudClient extends CloudClientBase {
  async execution_create(request: {
    evidence: EvidenceInput & { input_text?: string; episode_uuids?: string[] };
    idempotency_key: string;
    recipe_reference?: RecipeReference;
    clarification_mode?: 'required' | 'unattended';
  }, signal?: AbortSignal) {
    if (!request?.idempotency_key)
      throw new TypeError('idempotency_key must be a nonempty string');
    const clarificationMode = z.enum(['required', 'unattended']).default('required').parse(request.clarification_mode);
    const episode_uuids = EpisodeUUIDsSchema.optional().parse(request.evidence?.episode_uuids);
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
        ...(episode_uuids?.length ? { episode_uuids } : {}),
        ...(clarificationMode === 'unattended' ? { clarification_mode: clarificationMode } : {}),
        ...evidence,
      },
    });
  }

  async execution_append_evidence(id: string, evidence: EvidenceInput) {
    if (Object.hasOwn(evidence ?? {}, 'episode_uuids'))
      throw new TypeError('episode_uuids requires execution_create');
    if (Object.hasOwn(evidence ?? {}, 'input_text'))
      throw new TypeError('input_text requires execution_create');
    const body = await evidenceBody(evidence, undefined, true);
    return this.request('POST', `/executions/${segment(id)}/evidence`, {
      body,
    });
  }

  async recipes_upsert(
    path: string | URL,
    options: RecipeUpsertOptions = {},
  ): Promise<RecipeUpsertResult> {
    const upload = validateRecipeUpsertOptions(options);
    return uploadRecipeZip(this, await openRecipeZip(path), upload);
  }

}
