export * from './rsi/index.js';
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
} from './memory.js';
export type {
  MemoryIngest,
  ExperiencePatternEvent,
  ExperienceBatchItem,
  EnvironmentConstraint,
  RuleAttribution,
  MemoryRecallResult,
  RecalledExperiencePattern,
  RecallFeedbackItem,
  FileUpload,
  StoredFile,
  UnpackedFiles,
  EpisodeSource,
  DocumentUpload,
  DocumentUploadResult,
  DocumentBatch,
  MemoryEndpointOptions,
} from './memory.js';
export { createVirtualUser, listVirtualUsers, getVirtualUser, VirtualUserError } from './virtual-users.js';
export type { VirtualUser, VirtualUserOptions } from './virtual-users.js';

export { cosens, COSENS_SCOPE } from "./wrapper.js";
export type { CoSensOptions, Scope, WrappedClient, CoSensStreamError, CoSensStreamRunner } from "./wrapper.js";

export { ToolBatchError, ToolCancelled, ToolHandoff } from './tools.js';
export type { ToolReceipt, ToolRejection } from './tools.js';
