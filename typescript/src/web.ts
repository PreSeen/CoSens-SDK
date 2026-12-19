// `cosens-sdk/web`: the cloud clients on fetch alone, for browsers, Cloudflare
// Workers and other runtimes without Node's file system or subprocesses. Local
// RSI, path uploads and the OpenAI-client wrapper need the Node entry points.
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
  uploadFile,
  documentUpload,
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
  FileUpload,
  FileUploadOptions,
  StoredFile,
  UnpackedFiles,
  EpisodeSource,
  DocumentUpload,
  DocumentUploadOptions,
  DocumentUploadResult,
  DocumentBatch,
} from './memory-core.js';
export { createVirtualUser, listVirtualUsers, getVirtualUser, VirtualUserError } from './virtual-users.js';
export type { VirtualUser, VirtualUserOptions } from './virtual-users.js';
export { CloudClient } from './rsi/web-cloud.js';
export type { CloudDocument, CloudEvidence, CloudEvidenceFile, CloudRecipeReference } from './rsi/web-cloud.js';
export type { CloudOptions, RecipeUpsertOptions, RecipeUpsertResult } from './rsi/cloud-core.js';
export { RSIError } from './rsi/models.js';
