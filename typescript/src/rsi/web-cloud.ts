// Cloud RSI client for browsers and edge runtimes: materials are passed as
// content instead of local paths.
import { z } from 'zod';
import {
  CloudClientBase,
  MAX_RECIPE_ZIP_BYTES,
  uploadRecipeZip,
  validateRecipeUpsertOptions,
  segment,
  type RecipeUpsertOptions,
  type RecipeUpsertResult,
} from './cloud-core.js';
import { EpisodeUUIDsSchema, EvidenceCreatedAtSchema, TASK_INPUT_FILENAME, TaskInputTextSchema } from './models.js';

/** A document sent to cloud RSI: UTF-8 text, or bytes (sent as text when they are UTF-8, else base64). */
export type CloudDocument = { name: string; content: string | Uint8Array };
export type CloudEvidenceFile = CloudDocument & { role: string; verify_json_as?: string };
export type CloudEvidence = {
  /** The task context; required by execution_create, optional on an append. */
  context?: CloudDocument;
  files: CloudEvidenceFile[];
  created_at?: string;
};
/** A Recipe the execution should start from, as the content of its file. */
export type CloudRecipeReference = CloudDocument & { recipe_id?: string };

type UploadFields = { role?: string; recipe_id?: string; verify_json_as?: string };
type Upload = { name: string; content: string; encoding: 'utf-8' | 'base64' } & UploadFields;

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function upload(document: CloudDocument, label: string, extra: UploadFields = {}): Upload {
  const { name, content } = document ?? ({} as CloudDocument);
  if (typeof name !== 'string' || !name.trim() || /[\/\\\x00-\x1f\x7f]/.test(name))
    throw new TypeError(`${label} needs a file name without path separators`);
  if (typeof content === 'string') return { name, content, encoding: 'utf-8', ...extra };
  if (!(content instanceof Uint8Array)) throw new TypeError(`${label} content must be a string or Uint8Array`);
  try {
    return { name, content: new TextDecoder('utf-8', { fatal: true }).decode(content), encoding: 'utf-8', ...extra };
  } catch {
    return { name, content: base64(content), encoding: 'base64', ...extra };
  }
}

function evidenceBody(evidence: CloudEvidence, recipeReference?: CloudRecipeReference, append = false) {
  if (!Array.isArray(evidence?.files) || (!append && !evidence.context))
    throw new TypeError('evidence needs context and files');
  if (!evidence.context && !evidence.files.length)
    throw new TypeError('evidence needs context or files');
  const createdAt = evidence.created_at;
  if (createdAt !== undefined && !EvidenceCreatedAtSchema.safeParse(createdAt).success)
    throw new TypeError('evidence.created_at must be an ISO 8601 date and time with a timezone');
  const files: Upload[] = [];
  for (const file of evidence.files) {
    if (!file?.role) throw new TypeError('each evidence file needs name, content and role');
    if (file.role === 'recipe')
      throw new TypeError('supply the Recipe using execution_create.recipe_reference');
    files.push(upload(file, 'each evidence file', { role: file.role, verify_json_as: file.verify_json_as }));
  }
  if (recipeReference !== undefined) {
    const { recipe_id } = recipeReference;
    if (Object.hasOwn(recipeReference, 'recipe_version_id'))
      throw new TypeError('recipe_version_id requires local mode');
    if (recipe_id !== undefined && (typeof recipe_id !== 'string' || !recipe_id))
      throw new TypeError('recipe_reference.recipe_id must be a nonempty string');
    files.push(upload(recipeReference, 'recipe_reference', { role: 'recipe', ...(recipe_id === undefined ? {} : { recipe_id }) }));
  }
  return {
    ...(evidence.context ? { context: upload(evidence.context, 'evidence.context') } : {}),
    files,
    ...(createdAt === undefined ? {} : { created_at: createdAt }),
  };
}

function aborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
}

/**
 * Cloud RSI for browsers and edge runtimes. Same requests as the Node
 * `CloudClient`; materials are content, not paths.
 */
export class CloudClient extends CloudClientBase {
  async execution_create(request: {
    evidence: CloudEvidence & { input_text?: string; episode_uuids?: string[] };
    idempotency_key: string;
    recipe_reference?: CloudRecipeReference;
    clarification_mode?: 'required' | 'unattended';
  }, signal?: AbortSignal) {
    if (!request?.idempotency_key)
      throw new TypeError('idempotency_key must be a nonempty string');
    const clarificationMode = z.enum(['required', 'unattended']).default('required').parse(request.clarification_mode);
    const episode_uuids = EpisodeUUIDsSchema.optional().parse(request.evidence?.episode_uuids);
    const inputText = TaskInputTextSchema.optional().parse(request.evidence?.input_text);
    aborted(signal);
    const evidence = evidenceBody(request.evidence, request.recipe_reference);
    if (inputText !== undefined)
      evidence.files.push({ name: TASK_INPUT_FILENAME, content: inputText, encoding: 'utf-8', role: 'input' });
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

  async execution_append_evidence(id: string, evidence: CloudEvidence) {
    if (Object.hasOwn(evidence ?? {}, 'episode_uuids'))
      throw new TypeError('episode_uuids requires execution_create');
    if (Object.hasOwn(evidence ?? {}, 'input_text'))
      throw new TypeError('input_text requires execution_create');
    return this.request('POST', `/executions/${segment(id)}/evidence`, {
      body: evidenceBody(evidence, undefined, true),
    });
  }

  /** Uploads a Recipe ZIP given as bytes (at most 8 MiB). */
  async recipes_upsert(
    zip: { file: Blob; filename: string },
    options: RecipeUpsertOptions = {},
  ): Promise<RecipeUpsertResult> {
    const fields = validateRecipeUpsertOptions(options);
    const { file, filename } = zip ?? ({} as { file: Blob; filename: string });
    if (!(file instanceof Blob) || file.size === 0 || file.size > MAX_RECIPE_ZIP_BYTES)
      throw new TypeError('Recipe ZIP must be nonempty and at most 8 MiB');
    if (typeof filename !== 'string' || !filename.trim() || /[\/\\]/.test(filename))
      throw new TypeError('Recipe ZIP needs a file name without path separators');
    const typed = file.type ? file : new Blob([file], { type: 'application/zip' });
    return uploadRecipeZip(this, { file: typed, filename }, fields);
  }
}
