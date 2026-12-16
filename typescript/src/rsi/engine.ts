import { compactAnalysis } from './execution-data.js';
import {
  improves, parseProposal, recallPatterns, renderProposal, sendEvent, wikiEvents, type WikiDraft,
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
  currentFiles,
  digest,
  inside,
  read_snapshot,
  read_snapshot_text,
  workspace_files,
} from './materials.js';
import { replayUserRequest } from './replay-context.js';
import { failureDetails, ModelStatusError, ModelToolLimitError } from './model-error.js';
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
  FeedbackExtractionSchema,
  AssessmentSchema,
  RecipeSchema,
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
  wiki_events: Annotation<ReturnType<typeof wikiEvents>>(),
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
    const allowedPaths = [
      ...this.evidence(execution, true).map((file) => file.path),
      ...(execution.policy.test_task?.checks ?? []).map((check) => check.path),
    ];
    return new LearningLiterals([...files.values()], allowedPaths);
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
    let analysis: Analysis;
    for (let attempt = 0; ; attempt++) {
      analysis = AnalysisSchema.parse(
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
    const wiki = execution.policy.experience_mode === 'wiki';
    const source_ref = `${this.id}:${state.revision}:${round}`;
    const saved = wiki && execution.wiki?.source_ref === source_ref ? execution.wiki : undefined;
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
    const { task_presentation: _presentation, ...analysis } = state.analysis ?? {};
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
    const recalled = wiki ? await recallPatterns(execution,
      state.analysis!.rubrics.criteria.map(({ description }) => description).join('\n')) : undefined;
    if (recalled) {
      context.experience_wiki = { recalled, has_incumbent: !!execution.publication_base_version_id, can_run_scripts: true };
    }
    let draft: WikiDraft | undefined;
    let content: RecipeContent;
    for (let attempt = 0; ; attempt++) {
      const generated = await this.runtime.generate(
        context,
        files,
        join(this.directory(state.revision), `generate-${round}.json`),
        reuseRecipe,
      );
      if (recalled) {
        const proposal = parseProposal(generated, recalled, files, !!base);
        draft = { source_ref, proposal, revisions: recalled.map((row) => [row.experience_id, row.wiki.revision]) };
        content = proposal.no_action ? { ...base!.content } : renderProposal(proposal);
      } else content = RecipeSchema.parse(generated);
      if (typeof context.recipe_name === 'string')
        content.name = context.recipe_name;
      const fields = Object.values(content);
      for (const item of draft?.proposal.patterns ?? [])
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
      const version = draft?.proposal.no_action ? base! : this.store.append(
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
        wiki: draft,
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
    if (execution.test_request || execution.policy.experience_mode !== 'wiki') return this.test(state);
    const draft = execution.wiki!;
    const candidate = state.candidate!;
    if (draft.proposal.no_action) return { test: null };
    const full = (await this.test(state)).test;
    if (full.status === 'unverifiable' || execution.questions.some((q) => !(`${q.id}:${q.revision}` in execution.answers)))
      return { test: full };
    const base = execution.publication_base_version_id ? (await this.test({
      ...state, candidate: { ...candidate, version_id: execution.publication_base_version_id },
    })).test : undefined;
    if (base?.status === 'unverifiable') return { test: full };
    let selected = full;
    if (!improves(full, base)) {
      // Only remove the last atomic rule. Freeze the core, resources, inputs and rubric.
      const version = this.store.tx(() => {
        this.guard(state.revision);
        const recipe = this.store.get<Recipe>(candidate.recipe_id, 'recipe');
        const original = this.store.version<RecipeContent>(recipe.id, candidate.version_id);
        const content = { ...renderProposal(draft.proposal, true), name: original.content.name };
        const version = this.store.append(recipe, content, 'ablation:' + draft.source_ref, original.provenance);
        const resources = this.recipeResources(original);
        if (resources.size) stageRecipePackageFiles(this.recipeVersionDirectory(version), resources);
        return version;
      });
      const trial = (await this.test({ ...state, candidate: { ...candidate, version_id: version.id } })).test;
      if (improves(trial, base) && improves(trial, full)) selected = trial;
    }
    const promote = improves(selected, base);
    return {
      candidate: { ...candidate, version_id: selected.version_id }, test: selected,
      promote, wiki_events: wikiEvents(draft, promote, selected !== full),
    };
  }

  private async test(state: State): Promise<{ test: TestResult }> {
    const candidate = state.candidate!;
    const { round } = candidate;
    const recipe_id = this.store.resolveRecipeId(candidate.recipe_id);
    const version_id = this.store.resolveVersionId(candidate.version_id);
    const execution = this.inStage(state.revision, 'test', round);
    const id = `test:${this.id}:${state.revision}:${round}:${candidate.version_id}`;
    const previous = execution.test_results.find((test) => test.id === id || (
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
    if (task) await this.runTest(state, execution, result, task);
    else result.reason = state.analysis?.task_presentation?.missing_task
      ?? "There wasn't enough information to repeat the task and check the Recipe.";

    this.store.tx(() => {
      const current = this.guard(state.revision);
      this.store.save({
        ...current,
        test_results: [...current.test_results, result],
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

  private async runTest(
    state: State,
    execution: Execution,
    result: TestResult,
    task: NonNullable<Execution['policy']['test_task']>,
  ) {
    const recipe = this.store.version<RecipeContent>(
      result.recipe_id,
      result.version_id,
    );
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
    const host = task.replay_current_case
      ? /^([a-z][a-z\d-]*)-authoring:[^:]+$/u.exec(execution.policy.confirmation_ref)?.[1]
      : undefined;
    if (host &&
        !inputs.some((file) => file.path === file.snapshot && basename(file.path) === TASK_INPUT_FILENAME)) {
      // Explicit input_text takes precedence over the request in the host's sealed transcript.
      // The first context holds the request frozen at creation; a later context does not replace it.
      const context = execution.material_ids
        .flatMap((id) => this.client.material_get(id).files)
        .find((file) => file.role === 'context');
      const request = context && replayUserRequest(read_snapshot_text(context), host);
      if (request !== undefined) {
        testTask = { ...task, instruction: `${task.instruction}\n\nOriginal user request:\n${request}` };
      }
    }
    const attempt = join(this.directory(state.revision), uid('test-attempt'));
    const workspace = join(attempt, 'outputs');
    const scripts = join(attempt, 'scripts');
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    const resources = this.recipeResources(recipe);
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
    const replay = await this.replayStep(state, execution, result, () => this.runtime.execute(
      {
        recipe: recipe.content,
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
    if (!result.artifacts.length) {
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
    const files = [...result.artifacts, ...inputs];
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
    result.reason = assessment.reason;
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
      if (!result.checks.every((check) => check.passed))
        result.status = 'failed';
      else if (!execution.test_request && execution.policy.experience_mode === 'wiki' && rubrics.criteria.some(
        ({ required, id }) => required && scores.get(id) == null,
      )) result.status = 'unverifiable';
      else if (result.score !== null) {
        const failedRequired = rubrics.criteria.some(({ id, required }) => {
          const score = scores.get(id);
          return required && score != null && score < rubrics.pass_threshold;
        });
        result.status =
          result.score >= rubrics.pass_threshold && !failedRequired
            ? 'passed'
            : 'failed';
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

  private async commit(state: State) {
    // The test node checkpoint contains the exact payloads to retry after partial success.
    if (state.promote) this.checkIncumbent(this.guard(state.revision), state.candidate!);
    for (const event of state.wiki_events ?? []) await sendEvent(this.guard(state.revision), event);
    this.store.tx(() => {
      const execution = this.guard(state.revision);
      const candidate = state.candidate!;
      const provisional = execution.questions.some(
        (question) =>
          !(`${question.id}:${question.revision}` in execution.answers),
      );
      const result: ExecutionResult = {
        test_status: state.test?.status ?? 'unverifiable',
        ...(execution.test_request ? {} : { score: state.test?.score ?? null }),
        provisional,
        published: false,
      };
      const wiki = execution.policy.experience_mode === 'wiki' && !execution.test_request;
      if (wiki) result.wiki_decision = execution.wiki?.proposal.no_action ? 'no_action' : state.promote ? 'promote' : 'keep';
      const publish = wiki
        ? state.promote && !provisional && result.test_status === 'passed'
        : !execution.test_request || (!provisional && result.test_status === 'passed');
      if (publish && wiki) this.checkIncumbent(execution, candidate);
      if (publish)
        result.published = this.store.publishRecipeVersion(
          candidate.recipe_id,
          candidate.version_id,
        );
      const completed = this.store.save<Execution>({
        ...execution,
        recovery_config: undefined,
        status: 'completed',
        stage: 'done',
        progress_percent: 100,
        result,
        rubrics_version_id: state.rubric,
        recipe_id: this.store.resolveRecipeId(candidate.recipe_id),
        recipe_version_id: this.store.resolveVersionId(candidate.version_id),
      });
      freezeTaskArtifact(this.store, completed);
    });
    return {};
  }

  private finishWithAvailableRecipe(revision: number) {
    return this.store.tx(() => {
      const execution = this.guard();
      if (execution.input_revision !== revision || execution.policy.experience_mode === 'wiki') return false;
      if (execution.stage !== 'analyze' && execution.stage !== 'generate') return false;
      const recipe = this.availableRecipe(execution);
      if (!recipe) return false;
      const provisional = execution.questions.some(
        (question) => !(`${question.id}:${question.revision}` in execution.answers),
      );
      this.store.save<Execution>({
        ...execution,
        ...recipe,
        recovery_config: undefined,
        status: 'completed',
        stage: 'done',
        progress_percent: 100,
        result: { test_status: 'unverifiable', provisional, published: false },
        error: null,
      });
      return true;
    });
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
        const revision = this.guard().input_revision;
        const saved = await graph.getState(config);
        const state = saved.values as Partial<State>;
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
                  wiki_events: [],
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
          if (error instanceof ModelToolLimitError && this.finishWithAvailableRecipe(revision))
            return;
          if (this.guard().input_revision === revision) throw error;
        }
      }
    } finally {
      saver.db.close();
    }
  }
}
