// Memory client for Node: the fetch-only client of memory-core.ts plus uploads
// from local paths.
import { openAsBlob } from 'node:fs';
import { basename } from 'node:path';
import './user-agent.js';
import {
  blobSource,
  documentUploadFrom,
  uploadFrom,
  type DocumentUploadOptions,
  type DocumentUploadResult,
  type FileUploadOptions,
  type StoredFile,
  type UnpackedFiles,
  type UploadSource,
} from './memory-core.js';

export {
  MemoryError,
  DocumentSubmissionError,
  UploadOutcomeError,
  memoryRecall,
  memoryExperienceSearch,
  memoryExperienceUpsert,
  memoryExperienceBatch,
  agentMemoryRecall, memoryGet, timelineGet, recallFeedback,
  memoryWrite,
  memoryDelete,
  userGet,
  memoryIngest,
  getMemoryItems,
  getMemoryJob,
  getMemoryExperience,
  getMemory,
  getDocumentBatch,
} from './memory-core.js';
export type {
  MemoryEndpointOptions,
  MemoryIngest,
  ExperiencePatternEvent,
  ExperienceBatchItem,
  EnvironmentConstraint,
  RuleAttribution,
  RecalledExperiencePattern,
  MemoryRecallResult,
  RecallFeedbackItem,
  FileUploadOptions,
  StoredFile,
  UnpackedFiles,
  EpisodeSource,
  DocumentUploadOptions,
  DocumentUploadResult,
  DocumentBatch,
} from './memory-core.js';

export type FileUpload = FileUploadOptions & (
  | { /** Local file to send. */ path: string; file?: never }
  | { /** The bytes to send. A Blob that is not a File needs `filename`. */ file: Blob; path?: never }
);
export interface DocumentUpload extends DocumentUploadOptions {
  /** Local file to store with `uploadFile` first. */
  path?: string;
  /** Bytes to store with `uploadFile` first; a Blob that is not a File needs `filename`. */
  file?: Blob;
  filename?: string;
}

function pathSource(path: string, filename?: string, mimeType?: string): UploadSource {
  return async () => ({
    blob: await openAsBlob(path, mimeType === undefined ? undefined : { type: mimeType }),
    filename: filename ?? basename(path),
  });
}

/**
 * Stores a local file, or a Blob, in the CoSens file service, the first step of
 * a document upload. `baseUrl` here is the file service address, not the Memory API URL.
 */
export function uploadFile(options: FileUpload & { unpack: true }): Promise<UnpackedFiles>;
export function uploadFile(options: FileUpload & { unpack?: false }): Promise<StoredFile>;
export function uploadFile(options: FileUpload): Promise<StoredFile | UnpackedFiles>;
export async function uploadFile(options: FileUpload): Promise<StoredFile | UnpackedFiles> {
  if ((options.path === undefined) === (options.file === undefined))
    throw new TypeError('provide exactly one of path or file');
  const source = options.path !== undefined
    ? pathSource(options.path, options.filename, options.mimeType)
    : blobSource(options.file, options.filename, options.mimeType);
  return uploadFrom(source, options);
}

/** documentUpload of memory-core.ts that also takes a local `path`. */
export function documentUpload(options: DocumentUpload): Promise<DocumentUploadResult> {
  const { path, file, filename, ...rest } = options;
  if (path !== undefined && file !== undefined)
    throw new TypeError('provide exactly one of fileIds, fileId, path or file');
  const source = file !== undefined ? blobSource(file, filename) : path === undefined ? undefined : pathSource(path, filename);
  return documentUploadFrom(rest, source, 'path or file');
}
