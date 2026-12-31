/** Embedded RSI contracts. Secrets and model instances are never persisted. */
import { z } from 'zod';
import type { ModelOutputReason, UpstreamModelError } from './model-error.js';

export interface MaterialIssue {
  reason: 'file_too_large' | 'bundle_too_large' | 'too_many_files' | 'file_changed'
    | 'not_regular_file' | 'storage_full' | 'file_unavailable' | 'request_too_large';
  name?: string;
  role?: string;
  index?: number;
  actual?: number;
  limit?: number;
}

export class RSIError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    /** HTTP status of a cloud service error; undefined for local errors. */
    public readonly status?: number,
    public readonly issues?: MaterialIssue[],
  ) {
    super(message);
    this.name = 'RSIError';
  }
}
export const fail = (code: string, message: string): never => {
  throw new RSIError(code, message);
};
const text = z.string().min(1);
export const EvidenceCreatedAtSchema = z.union([
  z.iso.datetime({ offset: true }),
  z.iso.datetime({ offset: true, precision: -1 }),
]).refine((value) => {
  const timestamp = Date.parse(value);
  return !value.startsWith('0000-')
    && Number.isFinite(timestamp)
    && /^(?!0000)\d{4}-/.test(new Date(timestamp).toISOString());
}, 'evidence.created_at is outside the supported UTC date range');
export const TaskInputTextSchema = z.string().refine(
  (value) => /\S/u.test(value) && !value.includes('\0'),
  'input_text must contain non-whitespace text without NUL characters',
);
export const EpisodeUUIDsSchema = z.array(z.string().max(256).regex(/^\S+$/u)).max(16)
  .refine((ids) => new Set(ids).size === ids.length, 'episode_uuids must contain distinct IDs');
export const TASK_INPUT_FILENAME = 'task-input.txt';
export const ModelConfigSchema = z.strictObject({
  model: text,
  base_url: z
    .string()
    .refine((value) => {
      try {
        const u = new URL(value);
        return (
          ['http:', 'https:'].includes(u.protocol) &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash
        );
      } catch {
        return false;
      }
    }, 'base_url must be an HTTP(S) endpoint without credentials, query or fragment')
    .optional(),
  api_key_env: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .default('RSI_MODEL_API_KEY'),
  credential_scope: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  timeout: z.number().positive().max(3600).default(120),
  // Unset leaves the completion budget to the endpoint; reasoning models need more than a fixed 4096.
  max_tokens: z.number().int().positive().optional(),
});
export const LocalConfigSchema = z.strictObject({
  model: ModelConfigSchema,
  max_executions: z.number().int().min(1).max(32).default(2),
  max_model_requests: z.number().int().min(1).max(32).default(2),
  lease_seconds: z.number().min(3).max(3600).default(30),
  max_file_bytes: z
    .number()
    .int()
    .positive()
    .default(4 * 1024 * 1024),
  max_bundle_bytes: z
    .number()
    .int()
    .positive()
    .default(32 * 1024 * 1024),
  recursion_limit: z.number().int().min(4).max(500).default(40),
});
export type LocalConfig = z.output<typeof LocalConfigSchema>;
export type LocalConfigInput = z.input<typeof LocalConfigSchema>;
export function parseStoredLocalConfig(value: unknown): LocalConfig {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const { test_script_mode: _mode, test_python_image: _image, max_input_file_bytes: _limit, ...current } =
      value as Record<string, unknown>;
    return LocalConfigSchema.parse(current);
  }
  return LocalConfigSchema.parse(value);
}
export const JsonTargetSchema = z.string().min(1).max(512).refine(
  (p) => !/[\\:\0]/.test(p) && !p.split('/').some((part) => ['', '.', '..'].includes(part)),
  'verify_json_as must be a relative output path',
);
export const ManifestSchema = z.strictObject({
  context_path: text.nullish(),
  files: z
    .array(
      z.strictObject({
        path: text,
        role: z
          .enum(['input', 'artifact', 'reference', 'feedback', 'recipe'])
          .default('input'),
        description: z.string().default(''),
        verify_json_as: JsonTargetSchema.optional(),
      }).refine((file) => !file.verify_json_as || file.role === 'artifact',
        'verify_json_as requires a confirmed artifact'),
    )
    .max(1000)
    .default([]),
  source_session_id: z.string().nullable().optional(),
  source_task_id: z.string().nullable().optional(),
  capture_boundary: z.string().nullable().optional(),
  feedback_context: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type MaterialManifest = z.input<typeof ManifestSchema>;
export const RecipeReferenceSchema = z.strictObject({
  path: text,
  recipe_id: text.optional(),
  recipe_version_id: text.optional(),
}).refine(({ recipe_id, recipe_version_id }) => !recipe_version_id || !!recipe_id, {
  message: 'recipe_version_id requires recipe_id',
  path: ['recipe_version_id'],
});
export type RecipeReference = z.input<typeof RecipeReferenceSchema>;
export const EvidenceSchema = z
  .strictObject({
    material_id: z.string().regex(/^material_[0-9a-f]{32}$/),
    locator: text,
  })
  .refine(
    (e) => e.locator.startsWith(e.material_id + '/'),
    'locator must belong to material_id',
  );
export const FeedbackExtractionSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      kind: z.enum(['requirement', 'correction']),
      rule: text,
      evidence_refs: z.array(EvidenceSchema).min(1),
    }),
  ),
});
export const RubricsSchema = z
  .strictObject({
    criteria: z
      .array(
        z.strictObject({
          id: text,
          description: text,
          source: z.enum([
            'task',
            'user_feedback',
            'trajectory',
            'agent_inference',
          ]),
          evidence: z.array(EvidenceSchema).default([]),
          required: z.boolean().default(true),
        }),
      )
      .min(1),
    pass_threshold: z.number().min(0).max(1).default(0.8),
  })
  .refine(
    (r) => new Set(r.criteria.map((c) => c.id)).size === r.criteria.length,
    'criterion IDs must be unique',
  );
export type RubricsContent = z.input<typeof RubricsSchema>;
export function parseStoredRubrics(content: unknown) {
  if (content && typeof content === 'object' && 'requires_python' in content) {
    const { requires_python: _legacy, ...rubrics } = content;
    return RubricsSchema.parse(rubrics);
  }
  return RubricsSchema.parse(content);
}
export const QuestionSchema = z
  .strictObject({
    id: text,
    revision: z.number().int().positive().default(1),
    question: text,
    options: z
      .array(z.strictObject({ id: text, label: text }))
      .min(2)
      .max(3),
    assumption: text,
  })
  .refine(
    (q) => new Set(q.options.map((o) => o.id)).size === q.options.length,
    'option IDs must be unique',
  );
export type Question = z.output<typeof QuestionSchema>;
const AttributionSchema = z.strictObject({
  possible_causes: z
    .array(
      z.strictObject({
        observed_issue: text,
        reason: text,
        uncertainty: text,
        evidence_refs: z.array(EvidenceSchema).min(1),
      }),
    )
    .min(1),
});
const recipeName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\r\n]+$/u);
const presentationReason = z.string().trim().min(1).max(280);
export const AnalysisSchema = z
  .strictObject({
    recipe_name: recipeName.optional(),
    sufficient_information: z.boolean(),
    hypothesis: z.string().nullable().default(null),
    questions: z.array(QuestionSchema).default([]),
    rubrics: RubricsSchema,
    attribution: AttributionSchema.nullable().default(null),
    task_presentation: z.strictObject({
      language: z.string().regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,5}$/),
      missing_task: presentationReason,
      no_output: presentationReason,
      interrupted: presentationReason.optional(),
    }).optional(),
  })
  .refine(
    (a) =>
      a.sufficient_information
        ? !a.hypothesis && a.questions.length === 0
        : !!a.hypothesis && a.questions.length > 0,
    'only missing necessary information requires a hypothesis and questions',
  )
  .refine(
    (a) => new Set(a.questions.map((q) => q.id)).size === a.questions.length,
    'question IDs must be unique',
  );
export const NamedAnalysisSchema = AnalysisSchema.safeExtend({
  recipe_name: recipeName,
});
export function priorTurnsSchema(turns: { index: number }[]) {
  const eligible = new Set(turns.slice(0, -1).map((turn) => turn.index));
  return z.array(z.number().int().nonnegative()).refine(
    (ids) => new Set(ids).size === ids.length && ids.every((id) => eligible.has(id)),
    'Use only distinct earlier replay_turns indices. Omit the current turn.',
  );
}

export type Analysis = z.output<typeof AnalysisSchema> & {
  replay_prior_turns?: number[];
  feedback?: z.output<typeof FeedbackExtractionSchema>['items'];
};
const recipeText = z.string().trim().min(1);
export const RecipeMetadataSchema = z.object({
  name: recipeText,
  description: recipeText,
});
export const RecipeSchema = z.strictObject({
  ...RecipeMetadataSchema.shape,
  instructions: z.string().regex(/\S/u),
});
export type RecipeContent = z.output<typeof RecipeSchema>;
export const CheckSchema = z
  .strictObject({
    kind: z.enum(['exists', 'text_equals', 'text_contains', 'sha256']),
    path: text.refine(
      (p) =>
        !p.startsWith('/') &&
        !p.split('/').includes('..') &&
        !/[\\:]/.test(p) &&
        p !== '.' &&
        !p.endsWith('/'),
      'check path must be a relative workspace file',
    ),
    value: z.string().nullable().optional(),
  })
  .refine(
    (c) => c.kind === 'exists' || c.value != null,
    'check requires a value',
  );
export const PolicySchema = z.strictObject({
  artifact_confirmed: z.literal(true),
  confirmation_ref: text,
  max_rounds: z.number().int().min(1).max(10).default(2),
  test_task: z
    .strictObject({
      instruction: text,
      replay_current_case: z.literal(true).nullish(),
      input_locators: z.array(text).nullable().optional(),
      shared_reference_locators: z.array(text).nullable().optional(),
      checks: z.array(CheckSchema).default([]),
    })
    .nullable()
    .optional(),
});
export type ExecutionPolicy = z.input<typeof PolicySchema>;
export const AssessmentSchema = z.strictObject({
  verifiable: z.boolean(),
  scores: z.array(
    z
      .strictObject({
        criterion_id: text,
        status: z.enum(['verified', 'unverified']).default('verified'),
        score: z.number().min(0).max(1).nullable(),
        evidence: text,
        unverified_reason: z.enum(['not_applicable', 'insufficient_evidence']).nullish(),
      })
      .refine(
        ({ status, unverified_reason, evidence }) => unverified_reason == null ||
          (status === 'unverified' && evidence.trim().length > 0),
        'unverified_reason requires an unverified criterion with evidence',
      )
      .refine(
        ({ status, score }) => (status === 'unverified') === (score === null),
        'unverified criteria require null scores; verified criteria require numeric scores',
      ),
  ),
  reason: z.string(),
});
export const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
export type Kind = 'material' | 'execution' | 'rubrics' | 'recipe';
export interface ObjectMetadata {
  id: string;
  revision: number;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  name?: string;
  description?: string;
}
export interface EvidenceFile {
  verify_json_as?: string;
  path: string;
  snapshot: string;
  locator: string;
  role: string;
  description: string;
  sha256: string;
  size: number;
}
export interface Material extends ObjectMetadata {
  manifest: z.output<typeof ManifestSchema>;
  files: EvidenceFile[];
  status: 'ready';
}
export interface Version<C = unknown> {
  id: string;
  object_id: string;
  number: number;
  content: C;
  provenance: Record<string, unknown>;
  archived?: boolean;
  created_at: number;
}
export interface Versioned<C = unknown> extends ObjectMetadata {
  latest_version_id: string | null;
  active_version_id?: string | null;
  latest_qualified_version_id?: string | null;
  selected_version?: Version<C> | null;
}
export type Recipe = Omit<
  Versioned<RecipeContent>,
  'revision' | 'description'
> & {
  storage_path: string;
};
export interface TestResult {
  id: string;
  execution_id: string;
  recipe_id: string;
  version_id: string;
  rubrics_version_id: string;
  input_revision: number;
  round: number;
  status: 'passed' | 'failed' | 'unverifiable';
  score: number | null;
  scores: z.input<typeof AssessmentSchema>['scores'];
  checks: Array<(z.output<typeof CheckSchema> | { kind: 'json_equals'; path: string }) & { passed: boolean }>;
  artifacts: EvidenceFile[];
  reason?: string;
  error?: NonNullable<Execution['error']>;
  workspace?: string;
  trace_path?: string;
  evaluator_trace_path?: string;
}
export interface ExecutionResult {
  feedback_pending?: boolean;
  learning_decision?: 'promote' | 'keep' | 'no_action';
  test_status: TestResult['status'];
  score?: number | null;
  provisional: boolean;
  published: boolean;
}
export interface ExecutionAnswer {
  selected_option_ids: string[];
  question: string;
  question_revision: number;
  selected_options: Question['options'];
  text: string | null;
  continuation_execution_id?: string;
}
export interface Execution extends ObjectMetadata {
  episode_uuids?: string[];
  publication_base_version_id?: string | null;
  memory_region?: import('./cloud.js').CloudOptions['region'];
  rule_trials?: TestResult[];
  confirmation_tests?: TestResult[];
  pending_publication?: { input_revision: number; version_id: string };
  learning_draft?: import('./experience.js').LearningDraft;
  runtime_config: LocalConfig;
  recovery_config?: LocalConfig;
  material_ids: string[];
  policy: z.output<typeof PolicySchema>;
  base_execution_id: string | null;
  continuation_execution_id?: string;
  rubrics_version_id: string | null;
  base_recipe_version_id?: string | null;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  stage: string;
  progress_percent: number;
  input_revision: number;
  questions: Question[];
  question_history?: Question[];
  answers: Record<string, ExecutionAnswer>;
  recipe_id: string | null;
  recipe_version_id: string | null;
  result: ExecutionResult | null;
  test_results: TestResult[];
  error: {
    code: string;
    type: string;
    stage: string;
    subreason?: ModelOutputReason;
    finish_reason?: string;
    upstream_status?: number;
    upstream_error?: UpstreamModelError;
  } | null;
  analysis?: Omit<Analysis, 'questions' | 'rubrics'>;
  analyzed_input_revision?: number;
  test_request?: {
    recipe_id: string;
    version_id: string;
    rubrics_version_id: string;
  };
}
export interface Pagination {
  archived?: boolean;
  limit?: number;
  offset?: number;
}
export interface MetadataUpdate {
  name?: string;
  description?: string;
  archived?: boolean;
  expected_revision?: number;
}
export interface ExecutionCreate {
  material_ids: string[];
  policy: ExecutionPolicy;
  base_recipe_version_id?: string | null;
  base_execution_id?: string | null;
  idempotency_key?: string;
}
export interface ClarificationAnswer {
  question_id: string;
  question_revision: number;
  selected_option_ids: string[];
  text?: string | null;
  idempotency_key?: string;
}
export interface Runtime {
  diagnose?(context: Record<string, unknown>): Promise<unknown>;
  extract_feedback?(
    files: EvidenceFile[],
    trace_path: string,
    reuseRecipeOnLimit?: () => boolean,
  ): Promise<unknown>;
  analyze(
    context: Record<string, unknown>,
    files: EvidenceFile[],
    trace_path: string,
    reuseRecipeOnLimit?: () => boolean,
  ): Promise<unknown>;
  generate(
    context: Record<string, unknown>,
    files: EvidenceFile[],
    trace_path: string,
    reuseRecipeOnLimit?: () => boolean,
  ): Promise<unknown>;
  execute(
    context: Record<string, unknown>,
    files: EvidenceFile[],
    workspace: string,
    trace_path: string,
    reuseRecipeOnLimit?: () => boolean,
  ): Promise<unknown>;
  assess(
    context: Record<string, unknown>,
    files: EvidenceFile[],
    trace_path: string,
    reuseRecipeOnLimit?: () => boolean,
  ): Promise<unknown>;
}
