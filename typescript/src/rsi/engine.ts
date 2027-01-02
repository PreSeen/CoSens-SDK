import { compactAnalysis } from './execution-data.js';
import {
  environmentConstraints, objectiveGain, improves, parseProposal, recallExperiences, renderProposal, planRemovals, sendEvents, experienceEvents, type LearningDraft,
} from './experience.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import Database from 'better-sqlite3';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { traceable } from 'langsmith/traceable';
import type { RSIClient } from './client.js';
import {
  atomic_json,
  authorizedTestFiles,
  EVIDENCE_PAGE_CHARS,
  confirmedCaseFiles,
  jsonChecks,
  currentFiles,
  digest,
  inside,
  read_snapshot,
  read_snapshot_text,
  workspace_files,
} from './materials.js';
import { replayTurns, replayUserRequest } from './replay-context.js';
import { failureDetails, ModelStatusError } from './model-error.js';
import { LearningLiterals, rubricRuleText } from './portability.js';
import { uid } from './store.js';
import { stageProgress } from './progress.js';
import {
  assertStagedRecipePackageFiles,
  describeRecipeResources,
  readRecipeVersionResources,
  stageRecipePackageFiles,
} from './recipe-package.js';
import { freezeTaskArtifact } from './task.js';
import {
  AnalysisSchema,
  priorTurnsSchema,
  FeedbackExtractionSchema,
  AssessmentSchema,
  TASK_INPUT_FILENAME,
  parseStoredRubrics,
  RSIError,
  fail,
  type Analysis,
  type EvidenceFile,
  type Execution,
  type ExecutionResult,
  type RecipeContent,
  type Runtime,
  type TestResult,
  type Recipe,
  type Version,
} from './models.js';

function trialId(versionId: string, omitted: number[]) {
  return 'version_' + digest(Buffer.from(`ablation:${versionId}:${omitted.join(',')}`)).slice(0, 32);
}

interface Trial {
  original: Version<RecipeContent>;
  omitted: number[];
}

interface Candidate {
  recipe_id: string;
  version_id: string;
  round: number;
}

const State = Annotation.Root({
  revision: Annotation<number>(),
  analysis: Annotation<Analysis | null>(),
  rubric: Annotation<string>(),
  candidate: Annotation<Candidate | null>(),
  test: Annotation<TestResult | null>(),
  experience_events: Annotation<ReturnType<typeof experienceEvents>>(),
  promote: Annotation<boolean>(),
});
type State = typeof State.State;

export class Engine {
  constructor(
    private client: RSIClient,
    private runtime: Runtime,
    private owner: string,
    private fence: number,
    private id: string,
  ) {}

  private get store() {
    return this.client.store;
  }
  private guard(revision?: number) {
    return this.store.guard(this.id, this.owner, this.fence, revision);
  }

  private availableRecipe(execution: Execution) {
    if (execution.test_request) return undefined;
    const recipeId = execution.recipe_id ?? (execution.base_recipe_version_id
      ? this.store.version_by_id(execution.base_recipe_version_id, 'recipe').object_id
      : null);
    if (!recipeId) return undefined;
    const recipe = this.store.get<Recipe>(recipeId, 'recipe');
    if (recipe.archived_at || !recipe.active_version_id) return undefined;
    return { recipe_id: recipe.id, recipe_version_id: recipe.active_version_id };
  }

  private inStage(revision: number, stage: string, round = 1): Execution {
    return this.store.tx(() => {
      const execution = this.guard(revision);
      return this.store.save({
        ...execution,
        stage,
        progress_percent: Math.max(
          execution.progress_percent,
          stageProgress(stage, round, execution.policy.max_rounds),
        ),
      });
    });
  }

  private evidence(execution: Execution, forTest = false): EvidenceFile[] {
    const files = currentFiles(execution.material_ids.flatMap(
      (id) => this.client.material_get(id).files,
    ));
    const task = execution.policy.test_task;
    if (forTest) return authorizedTestFiles(files, task);
    if (task?.replay_current_case) return files;
    const heldOut = new Set(task?.input_locators);
    return files.filter((file) => !heldOut.has(file.locator));
  }

  private replaySource(execution: Execution, inputs: EvidenceFile[]) {
    const task = execution.policy.test_task;
    const host = task?.replay_current_case
      ? /^([a-z][a-z\d-]*)-authoring:[^:]+$/u.exec(execution.policy.confirmation_ref)?.[1]
      : undefined;
    if (!host || inputs.some((f) => f.path === f.snapshot && basename(f.path) === TASK_INPUT_FILENAME))
      return undefined;
    // Always bind the selection to the original submission, including retries.
    const file = execution.material_ids.flatMap((id) => this.client.material_get(id).files)
      .find((f) => f.role === 'context');
    return { host, file };
  }

  private learningLiterals(
    execution: Execution,
    ...sourceExecutionIds: unknown[]
  ) {
    const sources = new Map([[execution.id, execution]]);
    for (const id of sourceExecutionIds) {
      if (typeof id === 'string' && !sources.has(id))
        sources.set(id, this.store.get<Execution>(id, 'execution'));
    }
    const files = new Map<string, EvidenceFile>();
    for (const source of sources.values()) {
      const authorized = new Set(
        this.evidence(source, true).map((f) => f.locator),
      );
      const replaysCurrentCase = source.policy.test_task?.replay_current_case;
      for (const file of this.evidence(source))
        if (replaysCurrentCase || !authorized.has(file.locator))
          files.set(file.locator, file);
    }
    const testFiles = this.evidence(execution, true);
    const allowedPaths = [
      ...testFiles.map((file) => file.path),
      ...(execution.policy.test_task?.checks ?? []).map((check) => check.path),
      // A replay of the current case must write these declared outputs, so a rule may name them.
      ...(execution.policy.test_task?.replay_current_case ? this.evidence(execution) : [])
        .flatMap((file) => file.verify_json_as ?? []),
    ];
    // Only the snapshot generated from input_text is its own source path.
    const requests = testFiles
      .filter((file) => file.path === file.snapshot && basename(file.path) === TASK_INPUT_FILENAME)
      .map(read_snapshot_text);
    return new LearningLiterals([...files.values()], allowedPaths, requests);
  }

  private directory(revision: number) {
    return join(
      this.client.data_dir,
      'executions',
      this.id,
      `input-${revision}-lease-${this.fence}`,
    );
  }

  private context(execution: Execution) {
    const { test_task: _testTask, ...policy } = execution.policy;
    return {
      answers: Object.fromEntries(
        Object.entries(execution.answers).map(
          ([key, { continuation_execution_id: _child, ...answer }]) => [
            key,
            answer,
          ],
        ),
      ),
      policy,
    };
  }

  private async analyze(state: State) {
    const execution = this.inStage(state.revision, 'analyze');
    if (execution.analyzed_input_revision === state.revision) {
      return {
        analysis: {
          ...execution.analysis!,
          questions: execution.questions,
          rubrics: parseStoredRubrics(
            this.store.version_by_id(execution.rubrics_version_id!, 'rubrics')
              .content,
          ),
        },
        rubric: execution.rubrics_version_id!,
      };
    }
    const fixed = execution.test_request?.rubrics_version_id;
    const fixedRubrics = fixed
      ? parseStoredRubrics(this.store.version_by_id(fixed, 'rubrics').content)
      : undefined;
    const files = this.evidence(execution);
    const literals = this.learningLiterals(execution);
    const reuseRecipe = () => !!this.availableRecipe(this.guard(state.revision));
    let feedback: Analysis['feedback'];
    if (!fixed && this.runtime.extract_feedback) {
      const sources = files.filter(
        ({ role }) => role === 'context' || role === 'feedback',
      );
      feedback = sources.length
        ? FeedbackExtractionSchema.parse(
            await this.runtime.extract_feedback(
              sources,
              join(this.directory(state.revision), 'feedback-extraction.json'),
              reuseRecipe,
            ),
          ).items
        : [];
      const sourceLocators = new Set(sources.map(({ locator }) => locator));
      if (
        feedback.some(({ evidence_refs }) =>
          evidence_refs.some(({ locator }) => !sourceLocators.has(locator)),
        ) ||
        literals.foundIn(feedback.map(({ rule }) => rule))
      )
        fail(
          'invalid_model_output',
          'Extracted feedback contains learning-only details or unauthorized evidence references',
        );
    }
    const feedbackLocators = new Set(
      feedback?.flatMap(({ evidence_refs }) =>
        evidence_refs.map(({ locator }) => locator),
      ),
    );
    const recipeName = this.store.executionRecipeName(execution);
    const context: Record<string, unknown> = {
      ...this.context(execution),
      recipe_name: recipeName,
      fixed_rubrics: fixedRubrics,
      user_feedback: feedback,
    };
    const source = execution.policy.test_task?.replay_current_case
      ? this.replaySource(execution, authorizedTestFiles(files, execution.policy.test_task))
      : undefined;
    const turns = source?.file ? replayTurns(read_snapshot_text(source.file), source.host) : [];
    const selection = turns.length > 1;
    if (selection) {
      // A bounded preview identifies each original user turn without copying the full transcript.
      const size = Math.max(1, Math.floor(EVIDENCE_PAGE_CHARS / turns.length));
      context.replay_turns = turns.map(({ index, text }) => ({ index, preview: text.slice(0, size) }));
    }
    // Older custom runtimes can still return their original Analysis shape.
    const schema = selection
      ? AnalysisSchema.safeExtend({ replay_prior_turns: priorTurnsSchema(turns).optional() })
      : AnalysisSchema;
    let analysis: Analysis;
    for (let attempt = 0; ; attempt++) {
      analysis = schema.parse(
        await this.runtime.analyze(
          context,
          files,
          join(this.directory(state.revision), 'analysis.json'),
          reuseRecipe,
        ),
      );
      const ungroundedFeedback =
        feedback !== undefined &&
        analysis.rubrics.criteria.some(
          ({ source, evidence }) =>
            source === 'user_feedback' &&
            !evidence.some(({ locator }) => feedbackLocators.has(locator)),
        );
      if (
        (recipeName ||
          !analysis.recipe_name ||
          !literals.foundIn([analysis.recipe_name])) &&
        (fixedRubrics ||
          (!literals.foundIn(rubricRuleText(analysis.rubrics)) &&
            !ungroundedFeedback))
      )
        break;
      if (attempt === 2)
        fail(
          'invalid_model_output',
          'Recipe name or Rubric rules contain learning-only details or unsupported feedback citations',
        );
      context.portability_feedback =
        'Rewrite the Rubric as reusable rules for any future input. Express the requirements without copying details or references specific to past executions. Refer to input roles instead of naming learning source files. Use an evidence reference from an extracted rule for every user_feedback criterion. If asked to propose a Recipe name, make it reusable and omit learning-only details.';
    }
    const locators = new Set(files.map((file) => file.locator));
    for (const cause of analysis.attribution?.possible_causes ?? []) {
      if (cause.evidence_refs.some((ref) => !locators.has(ref.locator))) {
        fail(
          'invalid_model_output',
          'Attribution contains unauthorized evidence references',
        );
      }
    }
    if (fixedRubrics) analysis.rubrics = fixedRubrics;
    else {
      for (const criterion of analysis.rubrics.criteria) {
        if (
          (criterion.source !== 'agent_inference' &&
            !criterion.evidence.length) ||
          criterion.evidence.some((ref) => !locators.has(ref.locator))
        ) {
          fail(
            'invalid_model_output',
            'Rubrics contain missing or unauthorized evidence references',
          );
        }
      }
    }
    if (recipeName) delete analysis.recipe_name;
    if (feedback !== undefined) analysis.feedback = feedback;
    for (const question of analysis.questions)
      question.revision = state.revision;
    return this.store.tx(() => {
      const current = this.guard(state.revision);
      let rubric = fixed;
      if (!rubric) {
        const object = this.store.insert('rubrics', {
          name: 'Rubrics for ' + this.id,
          description: '',
          latest_version_id: null,
        });
        rubric = this.store.append(object, analysis.rubrics, undefined, {
          execution_id: this.id,
          input_revision: state.revision,
        }).id;
      }
      this.store.save({
        ...current,
        name: this.store.executionRecipeName(current) ?? analysis.recipe_name,
        questions: analysis.questions,
        question_history: [...(current.question_history ?? []), ...current.questions],
        analysis: compactAnalysis(analysis),
        analyzed_input_revision: state.revision,
        rubrics_version_id: rubric,
      });
      return { analysis, rubric };
    });
  }

  private recipeVersionDirectory(version: Version<RecipeContent>): string {
    const recipe = this.store.get<Recipe>(version.object_id, 'recipe');
    return join(this.store.root, recipe.storage_path, version.id);
  }

  private recipeResources(version: Version<RecipeContent>): Map<string, Uint8Array> {
    try {
      return readRecipeVersionResources(this.recipeVersionDirectory(version));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || version.provenance.source === 'cloud') throw error;
      // Some old Markdown-only versions did not have an on-disk version directory.
      return new Map();
    }
  }

  private async generate(state: State): Promise<{ candidate: Candidate }> {
    const round = (state.candidate?.round ?? 0) + 1;
    const execution = this.inStage(state.revision, 'generate', round);
    if (execution.test_request) {
      const request = execution.test_request;
      return {
        candidate: {
          recipe_id: request.recipe_id,
          version_id: request.version_id,
          round,
        },
      };
    }
    const key = `recipe:${this.id}:${state.revision}:${round}`;
    const source_ref = `${this.id}:${state.revision}:${round}`;
    const saved = execution.learning_draft?.source_ref === source_ref ? execution.learning_draft : undefined;
    const baseId = state.candidate?.version_id ?? execution.base_recipe_version_id ?? execution.publication_base_version_id;
    const base = baseId
      ? this.store.version_by_id<RecipeContent>(baseId, 'recipe')
      : undefined;
    const resources = base ? this.recipeResources(base) : new Map<string, Uint8Array>();
    const cached = saved?.proposal.no_action ? base : this.store.operation<RecipeContent>(key);
    if (cached) {
      if (resources.size && cached !== base) stageRecipePackageFiles(this.recipeVersionDirectory(cached), resources);
      return {
        candidate: {
          recipe_id: cached.object_id,
          version_id: cached.id,
          round,
        },
      };
    }
    const files = this.evidence(execution);
    const recipeFile = files.find((file) => file.role === 'recipe');
    const literals = this.learningLiterals(
      execution,
      base?.provenance.execution_id,
    );
    const { task_presentation: _presentation, replay_prior_turns: _turns, ...analysis } = state.analysis ?? {};
    const context: Record<string, unknown> = {
      ...this.context(execution),
      recipe_name: this.store.executionRecipeName(execution),
      analysis: state.analysis && {
        ...analysis,
        rubrics: parseStoredRubrics(state.analysis.rubrics),
      },
      previous_test: state.test,
      base_recipe:
        base?.content ??
        (recipeFile ? read_snapshot(recipeFile).text : undefined),
      ...(resources.size ? { base_recipe_resources: describeRecipeResources(resources) } : {}),
    };
    const reuseRecipe = () => !!this.availableRecipe(this.guard(state.revision));
    const recalled = await recallExperiences(execution,
      state.analysis!.rubrics.criteria.map(({ description }) => description).join('\n'));
    const environment_constraints = environmentConstraints(files, resources.size > 0);
    context.experience_learning = {
      recalled, has_incumbent: !!execution.publication_base_version_id, can_run_scripts: true, environment_constraints,
    };
    let draft: LearningDraft;
    let content: RecipeContent;
    for (let attempt = 0; ; attempt++) {
      const generated = await this.runtime.generate(
        context,
        files,
        join(this.directory(state.revision), `generate-${round}.json`),
        reuseRecipe,
      );
      const proposal = parseProposal(generated, recalled, files, !!base);
      const { description, instructions, ...plan } = proposal;
      draft = {
        source_ref, proposal: plan, environment_constraints,
        revisions: recalled.map((row) => [row.experience_id, row.pattern?.revision ?? 0]),
        verified: recalled.filter((row) => row.pattern?.status === 'addressed').map((row) => row.experience_id),
      };
      content = proposal.no_action ? { ...base!.content } : renderProposal(proposal, [], environment_constraints);
      if (typeof context.recipe_name === 'string')
        content.name = context.recipe_name;
      const fields = [...Object.values(content), proposal.name, description, instructions];
      for (const item of draft.proposal.patterns)
        fields.push(item.situation, item.action, item.root_cause);
      if (!literals.foundIn(fields)) break;
      if (attempt === 2)
        fail(
          'invalid_model_output',
          'Recipe rules contain learning-only literals',
        );
      context.portability_feedback =
        'Rewrite the Recipe as reusable rules for any future input. Express the procedure without copying details or references specific to past executions. Refer to input roles instead of naming learning source files.';
    }

    return this.store.tx(() => {
      const current = this.guard(state.revision);
      const recipeId =
        state.candidate?.recipe_id ?? current.recipe_id ?? base?.object_id;
      const recipe = recipeId
        ? this.store.get<Recipe>(recipeId, 'recipe')
        : this.store.createRecipe(current.name ?? content.name);
      if (recipe.archived_at)
        fail('invalid_state', 'recipe was archived during learning');
      const name = recipe.name ?? current.name ?? content.name;
      const version = draft.proposal.no_action ? base! : this.store.append(
        { ...recipe, name },
        { ...content, name },
        key,
        {
          execution_id: this.id,
          input_revision: state.revision,
          rubrics_version_id: state.rubric,
        },
      );
      if (resources.size && version !== base) stageRecipePackageFiles(this.recipeVersionDirectory(version), resources);
      this.store.save({
        ...current,
        learning_draft: draft,
        name,
        recipe_id: recipe.id,
        recipe_version_id: version.id,
      });
      return {
        candidate: {
          recipe_id: recipe.id,
          version_id: version.id,
          round,
        },
      };
    });
  }

  private checkIncumbent(execution: Execution, candidate: Candidate) {
    const active = this.store.get<Recipe>(candidate.recipe_id, 'recipe').active_version_id;
    const base = execution.publication_base_version_id;
    if (active !== (base ? this.store.resolveVersionId(base) : null))
      fail('conflict', 'Recipe changed during paired replay');
  }

  private async evaluate(state: State) {
    const execution = this.guard(state.revision);
    if (execution.test_request) return this.test(state);
    const draft = execution.learning_draft!;
    const candidate = state.candidate!;
    if (draft.proposal.no_action) return { test: null };
    const full = (await this.test(state)).test;
    if (full.status === 'unverifiable' || execution.questions.some((q) => !(`${q.id}:${q.revision}` in execution.answers)))
      return { test: full };
    const base = execution.publication_base_version_id ? (await this.test({
      ...state, candidate: { ...candidate, version_id: execution.publication_base_version_id },
    })).test : undefined;
    if (base?.status === 'unverifiable') return { test: full };
    const original = this.store.version<RecipeContent>(full.recipe_id, full.version_id);
    const incumbent = base && this.store.version<RecipeContent>(base.recipe_id, base.version_id);
    const existing = new Set(incumbent?.content.instructions.split(/\r?\n/u));
    const trials = new Map<string, TestResult>();
    const wins = improves(full, base);
    let selected = full;
    let removal: Trial | undefined;
    // Persist only the ordered subsets, so a resumed evaluation cannot diagnose twice or change its budget.
    const removals = draft.removals ?? await planRemovals(
      draft.proposal, existing, full, base, this.runtime.diagnose?.bind(this.runtime),
    );
    if (!draft.removals && removals.length) {
      this.store.tx(() => {
        const current = this.guard(state.revision);
        this.store.save({ ...current, learning_draft: { ...draft, removals } });
      });
    }
    for (const omitted of removals) {
      const version_id = trialId(original.id, omitted);
      const trial = (await this.test({ ...state, candidate: { ...candidate, version_id } }, { original, omitted })).test;
      if (omitted.length === 1) trials.set(draft.proposal.rules[omitted[0]].id, trial);
      if (omitted.length < draft.proposal.rules.length && !wins && improves(trial, base) && improves(trial, full)) {
        selected = trial;
        removal = { original, omitted };
        break;
      }
    }
    let promote = improves(selected, base);
    const comparison = base ?? (removal ? full : undefined);
    let confirmedRemoval: string | undefined;
    if (promote && comparison && !objectiveGain(selected, comparison)) {
      const repeat = (version_id: string, trial?: Trial) =>
        this.test({ ...state, candidate: { ...candidate, version_id } }, trial, true);
      const winner = await repeat(selected.version_id, removal);
      const other = await repeat(comparison.version_id);
      promote = improves(winner.test, other.test);
      if (!promote) selected = full;
      // A repeated win over the incumbent tells us nothing more about the omitted rule.
      else if (removal?.omitted.length === 1 && comparison === full)
        confirmedRemoval = draft.proposal.rules[removal.omitted[0]].id;
    }
    return {
      candidate: { ...candidate, version_id: selected.version_id }, test: selected,
      promote, experience_events: experienceEvents(draft, promote, full, selected, trials, execution.episode_uuids, confirmedRemoval),
    };
  }

  private async test(state: State, trial?: Trial, confirmation = false): Promise<{ test: TestResult }> {
    const candidate = state.candidate!;
    const { round } = candidate;
    const recipe_id = this.store.resolveRecipeId(candidate.recipe_id);
    const version_id = this.store.resolveVersionId(candidate.version_id);
    const execution = this.inStage(state.revision, 'test', round);
    const id = `test:${this.id}:${state.revision}:${round}:${candidate.version_id}` + (confirmation ? ':confirm' : '');
    const collection = confirmation ? 'confirmation_tests' : trial ? 'rule_trials' : 'test_results';
    const results = execution[collection] ?? [];
    const previous = results.find((test) => test.id === id || (
      test.input_revision === state.revision && test.round === round
      && test.recipe_id === recipe_id && test.version_id === version_id
    ));
    if (previous) return { test: previous };
    const result: TestResult = {
      id,
      execution_id: this.id,
      recipe_id,
      version_id,
      rubrics_version_id: state.rubric,
      input_revision: state.revision,
      round,
      status: 'unverifiable',
      score: null,
      scores: [],
      checks: [],
      artifacts: [],
    };
    const task = execution.policy.test_task;
    if (task) await this.runTest(state, execution, result, task, confirmation, trial);
    else result.reason = state.analysis?.task_presentation?.missing_task
      ?? "There wasn't enough information to repeat the task and check the Recipe.";

    this.store.tx(() => {
      const current = this.guard(state.revision);
      this.store.save({
        ...current,
        [collection]: [...current[collection] ?? [], result],
      });
    });
    return { test: result };
  }

  private async replayStep<T>(
    state: State,
    execution: Execution,
    result: TestResult,
    call: () => Promise<T>,
  ): Promise<{ value: T } | null> {
    try {
      return { value: await call() };
    } catch (error) {
      const modelError = error instanceof ModelStatusError
        ? ![401, 403].includes(error.status)
        : error instanceof RSIError && ['invalid_model_output', 'model_unavailable', 'timeout'].includes(error.code);
      if (execution.test_request || !modelError) throw error;
      const current = this.guard(state.revision);
      result.reason = state.analysis?.task_presentation?.interrupted
        ?? "We couldn't finish checking the Recipe.";
      result.error = failureDetails(error, current.stage);
      return null;
    }
  }

  private trialContent(execution: Execution, { original, omitted }: Trial) {
    const { proposal, environment_constraints } = execution.learning_draft!;
    return { ...renderProposal(proposal, omitted, environment_constraints), name: original.content.name };
  }

  private async runTest(
    state: State,
    execution: Execution,
    result: TestResult,
    task: NonNullable<Execution['policy']['test_task']>,
    confirmation: boolean,
    trial?: Trial,
  ) {
    const recipe = trial
      ? { ...trial.original, id: result.version_id, content: this.trialContent(execution, trial) }
      : this.store.version<RecipeContent>(result.recipe_id, result.version_id);
    const rubricVersion = this.store.version_by_id(state.rubric, 'rubrics');
    const rubrics = parseStoredRubrics(rubricVersion.content);
    const literals = this.learningLiterals(
      execution,
      recipe.provenance.execution_id,
      rubricVersion.provenance.execution_id,
    );
    // Validate existing versions without rewriting the rules being tested.
    if (
      literals.foundIn(Object.values(recipe.content)) ||
      literals.foundIn(rubricRuleText(rubrics))
    )
      fail('invalid_model_output', 'Test rules contain learning-only literals');
    const testRubrics = {
      pass_threshold: rubrics.pass_threshold,
      criteria: rubrics.criteria.map(({ id, description, required }) => ({
        id,
        description,
        required,
      })),
    };
    const inputs = this.evidence(execution, true);
    let testTask = task;
    const source = this.replaySource(execution, inputs);
    if (source) {
      const request = source.file && replayUserRequest(
        read_snapshot_text(source.file), source.host, state.analysis?.replay_prior_turns,
      );
      if (request !== undefined) {
        testTask = { ...task, instruction: `${task.instruction}\n\nOriginal user request:\n${request}` };
      } else if (inputs.length === 0) {
        result.reason = state.analysis?.task_presentation?.language.toLowerCase().startsWith('zh')
          ? '无法确定原始业务任务。请提供 evidence.input_text，或提供包含业务请求和完整回复的对话。'
          : 'No completed user task could be identified for replay. Supply evidence.input_text or a transcript with the original request and completed reply.';
        return;
      }
    }
    const attempt = join(this.directory(state.revision), uid('test-attempt'));
    const workspace = join(attempt, 'outputs');
    const scripts = join(attempt, 'scripts');
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    const resources = this.recipeResources(trial?.original ?? recipe);
    const workspaceFiles = new Map<string, Uint8Array>();
    const scriptFiles = new Map<string, Uint8Array>();
    for (const [name, bytes] of resources) {
      if (name.startsWith('scripts/')) scriptFiles.set(name.slice('scripts/'.length), bytes);
      else workspaceFiles.set(name, bytes);
    }
    stageRecipePackageFiles(workspace, workspaceFiles);
    stageRecipePackageFiles(scripts, scriptFiles);
    const trace = join(attempt, 'executor-trace.json');
    atomic_json(join(attempt, 'test-input.json'), {
      test_task: testTask,
      recipe,
      rubrics_version_id: state.rubric,
    });
    const reuseRecipe = () => !execution.test_request;
    const referenceFiles = task.replay_current_case ? this.evidence(execution) : [];
    const replay = await this.replayStep(state, execution, result, () => this.runtime.execute(
      {
        ...(confirmation ? { confirmation } : {}),
        recipe: recipe.content,
        environment_constraints: environmentConstraints(referenceFiles, resources.size > 0),
        test_task: { instruction: testTask.instruction },
        criteria: testRubrics.criteria,
        ...(resources.size ? {
          package_files: [...resources.keys()].sort(),
          package_usage: 'Use staged package files at their exact paths. Keep them unchanged.',
        } : {}),
      },
      inputs,
      workspace,
      trace,
      reuseRecipe,
    ));
    if (replay) atomic_json(join(attempt, 'executor-result.json'), replay.value ?? null);
    this.guard(state.revision);
    assertStagedRecipePackageFiles(workspace, workspaceFiles);
    assertStagedRecipePackageFiles(scripts, scriptFiles);
    if (!replay) return;
    result.workspace = workspace;
    result.trace_path = trace;
    result.artifacts = workspace_files(workspace)
      .filter((path) => !workspaceFiles.has(relative(workspace, path).split(sep).join('/')))
      .sort()
      .map((path) =>
        this.file(
          path,
          'test/' + relative(workspace, path).split(sep).join('/'),
          'artifact',
          'Actual Recipe test output',
        ),
      );
    const references = jsonChecks(referenceFiles, result.artifacts);
    if (!result.artifacts.length) {
      result.checks = references;
      result.reason = state.analysis?.task_presentation?.no_output
        ?? 'The Recipe produced no files we could check.';
      return;
    }

    result.checks = task.checks.map((check) => {
      const path = inside(workspace, check.path);
      const bytes = result.artifacts.some((file) => file.path === path)
        ? readFileSync(path)
        : null;
      let passed = false;
      if (bytes) {
        switch (check.kind) {
          case 'exists':
            passed = true;
            break;
          case 'text_equals':
            passed = bytes.toString('utf8') === check.value;
            break;
          case 'text_contains':
            passed = bytes.toString('utf8').includes(check.value!);
            break;
          case 'sha256':
            passed = digest(bytes) === check.value;
            break;
        }
      }
      return { ...check, passed };
    });
    result.checks.push(...references);
    // The executor never sees the confirmed files; without them the evaluator recomputes from the
    // raw inputs and rejects the result the user confirmed.
    const files = [...result.artifacts, ...inputs, ...confirmedCaseFiles(referenceFiles)];
    if (existsSync(trace))
      files.push(
        this.file(
          trace,
          'trace/executor.json',
          'trace',
          'Actual executor tool calls and results',
        ),
      );
    this.inStage(state.revision, 'evaluate', result.round);
    const judgeTrace = join(attempt, 'evaluator-trace.json');
    const evaluated = await this.replayStep(state, execution, result, async () => {
      const parsed = AssessmentSchema.safeParse(await this.runtime.assess(
        {
          ...(confirmation ? { confirmation } : {}),
          test_task: testTask,
          rubrics: testRubrics,
          objective_checks: result.checks,
          recipe: recipe.content,
          ...(state.analysis?.task_presentation?.language
            ? { task_language: state.analysis.task_presentation.language }
            : {}),
        },
        files,
        judgeTrace,
        reuseRecipe,
      ));
      if (!parsed.success)
        return fail('invalid_model_output', 'Evaluator returned an invalid assessment');
      const assessment = parsed.data;
      const scores = new Map(
        assessment.scores.map((score) => [score.criterion_id, score.score]),
      );
      if (
        assessment.verifiable &&
        (scores.size !== assessment.scores.length ||
          scores.size !== rubrics.criteria.length ||
          rubrics.criteria.some((criterion) => !scores.has(criterion.id)))
      ) {
        fail(
          'invalid_model_output',
          'evaluator must report every fixed criterion exactly once',
        );
      }
      return { assessment, scores };
    });
    if (!evaluated) return;
    const { assessment, scores } = evaluated.value;
    result.evaluator_trace_path = judgeTrace;
    const mismatches = result.checks.filter((c) => c.kind === 'json_equals' && !c.passed);
    const mismatchReason = mismatches.length
      ? 'JSON differs from the confirmed delivery: ' + mismatches.map((c) => c.path).join(', ')
      : '';
    result.reason = mismatchReason || assessment.reason;
    result.scores = assessment.scores;
    if (assessment.verifiable) {
      const verifiedScores = [...scores.values()].filter(
        (score) => score !== null,
      );
      if (verifiedScores.length) {
        result.score =
          verifiedScores.reduce((sum, score) => sum + score, 0) /
          verifiedScores.length;
      }
      // A legacy null without an explicit exemption is still missing evidence.
      const inactive = new Set(assessment.scores
        .filter((s) => s.unverified_reason === 'not_applicable').map((s) => s.criterion_id));
      const missing = rubrics.criteria.filter(
        ({ required, id }) => required && scores.get(id) == null && !inactive.has(id),
      );
      const zh = state.analysis?.task_presentation?.language.toLowerCase().startsWith('zh');
      if (missing.length) {
        result.status = 'unverifiable';
        const ids = missing.map((c) => c.id).join(', ');
        result.reason = zh ? `必选项缺少验证证据，无法判定（${ids}）。` : `Missing evidence for required criteria (${ids}).`;
        if (mismatchReason) result.reason += ' ' + mismatchReason;
      } else if (!result.checks.every((check) => check.passed))
        result.status = 'failed';
      else if (result.score !== null) {
        const failedRequired = rubrics.criteria.filter(({ id, required }) => {
          const score = scores.get(id);
          return required && score != null && score < rubrics.pass_threshold;
        });
        result.status = result.score >= rubrics.pass_threshold && !failedRequired.length ? 'passed' : 'failed';
        if (result.score >= rubrics.pass_threshold && failedRequired.length) {
          const ids = failedRequired.map((c) => c.id).join(', ');
          result.reason = zh ? `必选项未达到通过阈值（${ids}）。` : `Required criteria below threshold (${ids}).`;
        }
      } else {
        const ids = [...scores.keys()].join(', ');
        result.reason = zh ? `没有可计分的评估项（${ids}）。` : `No verified criteria (${ids}).`;
      }
    }
    atomic_json(join(attempt, 'result.json'), result);
  }

  private file(
    path: string,
    locator: string,
    role: string,
    description: string,
  ): EvidenceFile {
    const data = readFileSync(path);
    return {
      path,
      snapshot: path,
      locator,
      role,
      description,
      sha256: digest(data),
      size: data.length,
    };
  }

  private activate(state: State, execution: Execution) {
    const candidate = state.candidate!;
    this.checkIncumbent(execution, candidate);
    const draft = execution.learning_draft!;
    const original = this.store.operation<RecipeContent>('recipe:' + draft.source_ref)!;
    if (candidate.version_id !== original.id) {
      // Only a promotion may turn a private comparison into a Recipe version.
      const omitted = draft.removals?.find((indices) => trialId(original.id, indices) === candidate.version_id);
      if (!omitted) return fail('invalid_state', 'Unknown rule comparison');
      const recipe = this.store.get<Recipe>(candidate.recipe_id, 'recipe');
      const version = this.store.append(recipe, this.trialContent(execution, { original, omitted }),
        `ablation:${original.id}:${omitted.join(',')}`, original.provenance, undefined, candidate.version_id);
      const resources = this.recipeResources(original);
      if (resources.size) stageRecipePackageFiles(this.recipeVersionDirectory(version), resources);
      execution.test_results.push(state.test!);
    }
    if (!this.store.publishRecipeVersion(candidate.recipe_id, candidate.version_id))
      fail('conflict', 'Recipe activation failed');
  }

  private complete(state: State, pending: boolean) {
    this.store.tx(() => {
      const current = this.guard(state.revision);
      const candidate = state.candidate!;
      const provisional = current.questions.some((question) =>
        !(`${question.id}:${question.revision}` in current.answers));
      const result: ExecutionResult = {
        test_status: state.test?.status ?? 'unverifiable',
        ...(current.test_request ? {} : { score: state.test?.score ?? null }),
        provisional,
        published: false,
      };
      const publish = !provisional && result.test_status === 'passed';
      if (current.test_request) {
        if (publish) result.published = this.store.publishRecipeVersion(candidate.recipe_id, candidate.version_id);
      } else {
        result.learning_decision = current.learning_draft?.proposal.no_action ? 'no_action' : state.promote ? 'promote' : 'keep';
        if (state.promote) {
          if (!publish) fail('invalid_state', 'Promotion requires a verified result');
          this.activate(state, current);
          result.published = true;
        }
      }
      const completed: Execution = {
        ...current,
        recovery_config: undefined,
        status: 'completed',
        stage: 'done',
        progress_percent: 100,
        result,
        rubrics_version_id: state.rubric,
        recipe_id: this.store.resolveRecipeId(candidate.recipe_id),
        recipe_version_id: this.store.resolveVersionId(candidate.version_id),
      };
      freezeTaskArtifact(this.store, completed);
      if (pending) {
        result.feedback_pending = true;
        completed.pending_publication = { input_revision: state.revision, version_id: candidate.version_id };
        completed.status = 'running';
        completed.stage = 'evaluate';
        completed.progress_percent = 99;
      }
      this.store.save(completed);
    });
  }

  private async commit(state: State) {
    const candidate = state.candidate!;
    const events = state.experience_events ?? [];
    const current = this.guard(state.revision);
    if (!state.promote || !events.length) {
      await sendEvents(current, events, false);
      this.complete(state, false);
      return {};
    }
    // Validate before activation, then commit the same immutable batch outside
    // SQLite. A resumed commit cannot publish twice or regenerate the events.
    if (!current.pending_publication) {
      this.checkIncumbent(current, candidate);
      await sendEvents(current, events, true);
      this.complete(state, true);
    }
    const checkPending = () => {
      const execution = this.guard(state.revision);
      const pending = execution.pending_publication;
      if (pending?.input_revision !== state.revision || pending.version_id !== candidate.version_id
          || !execution.result?.published || !execution.result.feedback_pending)
        fail('conflict', 'Pending feedback does not match the publication');
      return execution;
    };
    if (this.store.get<Recipe>(candidate.recipe_id, 'recipe').active_version_id !== candidate.version_id)
      fail('conflict', 'Pending feedback does not match the active Recipe');
    await sendEvents(checkPending(), events, false);
    this.store.tx(() => {
      const execution = checkPending();
      delete execution.result!.feedback_pending;
      this.store.save({
        ...execution, pending_publication: undefined, status: 'completed',
        stage: 'done', progress_percent: 100, recovery_config: undefined,
      });
    });
    return {};
  }

  async run(): Promise<void> {
    const directory = join(this.client.data_dir, 'executions', this.id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const checkpointPath = join(directory, `checkpoints-${this.fence}.sqlite3`);
    // A fresh lease copies the preceding checkpoint store so a stale worker cannot overwrite it.
    if (!existsSync(checkpointPath) && this.fence > 1) {
      const previous = join(directory, `checkpoints-${this.fence - 1}.sqlite3`);
      if (existsSync(previous)) {
        const db = new Database(previous, { readonly: true });
        try {
          await db.backup(checkpointPath);
        } finally {
          db.close();
        }
      }
    }
    // Reuse the SDK SQLite driver so checkpoints and the job queue use the same Node ABI.
    const saver = new SqliteSaver(new Database(checkpointPath));
    try {
      const graph = new StateGraph(State)
        .addNode('analyze', (state) => this.analyze(state))
        .addNode('generate', (state) => this.generate(state))
        .addNode('test_recipe', (state) => this.evaluate(state))
        .addNode('commit', (state) => this.commit(state))
        .addEdge(START, 'analyze')
        .addEdge('analyze', 'generate')
        .addEdge('generate', 'test_recipe')
        .addEdge('test_recipe', 'commit')
        .addEdge('commit', END)
        .compile({ checkpointer: saver });
      const config = {
        configurable: { thread_id: this.id },
        recursionLimit: 100,
        callbacks: [],
      };
      for (;;) {
        const { input_revision: revision, pending_publication } = this.guard();
        const saved = await graph.getState(config);
        const state = saved.values as Partial<State>;
        if (pending_publication && (state.revision !== revision || !saved.next.includes('commit')
            || !state.promote || !state.experience_events?.length
            || state.candidate?.version_id !== pending_publication.version_id))
          fail('invalid_state', 'The checkpoint for pending experience feedback is missing or stale');
        try {
          const input =
            state.revision === revision && saved.next.length
              ? null
              : {
                  revision,
                  analysis: null,
                  rubric: '',
                  candidate: null,
                  test: null,
                  experience_events: [],
                  promote: false,
                };
          await traceable(() => graph.invoke(input, config), {
            tracingEnabled: false,
          })();
          return;
        } catch (error) {
          if (error instanceof RSIError && error.code === 'input_changed')
            continue;
          // If the host supplied revised inputs mid-call, abandon errors from that stale run.
          if (this.guard().input_revision === revision) throw error;
        }
      }
    } finally {
      saver.db.close();
    }
  }
}
