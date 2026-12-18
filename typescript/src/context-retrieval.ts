import type { Turn } from './turn-boundary.js';

const RETRIEVAL_TIMEOUT_MS = 600;

type Outcome = { value: unknown } | { error: 'error' | 'authentication_failed' };
type Entry = { promise: Promise<Outcome>; controller: AbortController; waiters: number; done: boolean };
/** Create one scope per authenticated identity, including each virtual user. */
export class ContextScope {
  readonly #identity: string;
  constructor(identity: string) {
    if (typeof identity !== 'string' || !identity) throw new TypeError('scope identity must be a non-empty string');
    this.#identity = identity;
  }
  get identity(): string { return this.#identity; }
  cached = false;
  value: unknown;
  pending?: Entry;
  expires = 0;
  revision = 0;
  invalidate(): void {
    this.value = undefined; this.cached = false; this.pending = undefined; this.revision++;
  }
}
export type ProfileService = (scope: ContextScope, signal: AbortSignal) => Promise<unknown>;
export type RecallService = (scope: ContextScope, query: string, maxTokens: number, signal: AbortSignal) => Promise<unknown>;
export type RecipeService = (scope: ContextScope, query: string, signal: AbortSignal) => Promise<unknown>;
export interface ContextResult {
  /** Untrusted data. The caller must keep it separate from instructions. */
  externalContext: Record<string, unknown>;
  diagnostics: Record<string, 'error' | 'authentication_failed' | 'timeout' | 'invalid_result'>;
  cataloguePartial: boolean;
}
const run = (fn: () => Promise<unknown>): Promise<Outcome> =>
  Promise.resolve().then(fn).then(value => ({ value }), error => ({ error: [401, 403].includes(error?.status) ? 'authentication_failed' : 'error' }));

export class ContextEnricher {
  constructor(private services: { profile: ProfileService; recall: RecallService; recipes: RecipeService },
              private options: { memory?: boolean; recipe?: boolean } = {}) {}

  async enrich(_request: Record<string, unknown>, turn: Turn, scope: ContextScope, signal?: AbortSignal): Promise<ContextResult> {
    const result: ContextResult = { externalContext: {}, diagnostics: {}, cataloguePartial: false };
    if (turn.continuation || !turn.text) return result;
    const controller = new AbortController();
    const jobs: Record<string, Promise<Outcome>> = {};
    let profileEntry: Entry | undefined;
    let revision = scope.revision;
    if (this.options.memory !== false) {
      if (scope.cached && performance.now() >= scope.expires) {
        scope.invalidate();
      }
      revision = scope.revision;
      if (scope.cached) jobs.profile = Promise.resolve({ value: scope.value });
      else {
        if (!scope.pending) {
          const profileController = new AbortController();
          const entry: Entry = { controller: profileController, waiters: 0, done: false, promise: Promise.resolve({ value: null }) };
          entry.promise = run(() => this.services.profile(scope, profileController.signal)).then(outcome => {
            entry.done = true;
            if (scope.pending === entry) {
              scope.pending = undefined;
              if ('value' in outcome && outcome.value != null && !profileController.signal.aborted) {
                scope.value = outcome.value; scope.cached = true; scope.expires = performance.now() + 300_000;
              }
            }
            return outcome;
          });
          scope.pending = entry;
        }
        profileEntry = scope.pending;
        profileEntry.waiters++;
        jobs.profile = profileEntry.promise;
      }
      jobs.recall = run(() => this.services.recall(scope, turn.text!, 1000, controller.signal));
    }
    if (this.options.recipe !== false) jobs.recipes = run(() => this.services.recipes(scope, turn.text!, controller.signal));
    if (!Object.keys(jobs).length) return result;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    const deadline = new Promise<{ error: 'timeout' }>(resolve => {
      cancel = () => { controller.abort(); resolve({ error: 'timeout' }); };
      timer = setTimeout(cancel, RETRIEVAL_TIMEOUT_MS);
      if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, {once:true});
    });
    const entries = await Promise.all(Object.entries(jobs).map(async ([name, job]) => [name, await Promise.race([job, deadline])] as const));
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
    if (profileEntry && --profileEntry.waiters === 0 && !profileEntry.done) {
      if (scope.pending === profileEntry) scope.pending = undefined;
      profileEntry.controller.abort();
    }
    for (const [name, outcome] of entries) {
      if ('error' in outcome) result.diagnostics[name] = outcome.error;
      else {
        let value = outcome.value;
        if (name === 'recipes') {
          if (!Array.isArray(value) || value.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
            result.diagnostics[name] = 'invalid_result'; continue;
          }
          const kept: unknown[] = [];
          try {
            for (const item of value) {
              if (JSON.stringify([...kept, item]).length > 4000) { result.cataloguePartial = true; continue; }
              kept.push(item);
            }
          } catch {
            result.diagnostics[name] = 'invalid_result'; continue;
          }
          value = kept;
        }
        if (value && (!Array.isArray(value) || value.length) && (typeof value !== 'object' || Object.keys(value).length)) result.externalContext[name] = value;
      }
    }
    if (Object.values(result.diagnostics).includes('authentication_failed')) scope.invalidate();
    if (scope.revision !== revision) delete result.externalContext.profile;
    return result;
  }
}
