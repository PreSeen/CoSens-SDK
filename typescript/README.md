# CoSens TypeScript RSI SDK

Use Node.js 22.12 or later. Install the published SDK with `npm install cosens-sdk`.

## Install from source

Clone the repository, then build a package in its `typescript` directory:

```sh
git clone https://github.com/PreSeen/CoSens-SDK.git
cd CoSens-SDK/typescript
npm ci
npm pack
```

In your Agent project, install the generated `cosens-<version>.tgz` using its absolute path:

```sh
npm install /absolute/path/to/CoSens-SDK/typescript/cosens-*.tgz
```

The package is an ES module. CommonJS code can load it with `require('cosens-sdk/rsi')`, which Node.js supports for ES modules from 22.12. The entry points are `cosens-sdk` (everything), `cosens-sdk/rsi` and `cosens-sdk/memory`.

Cloud mode is the default. The client uses `COSENS_API_KEY` for authentication and uploads the supplied `evidence` and optional `recipe_reference`. Cloud `execution_create` and `execution_append_evidence` both forward an optional `evidence.created_at` ISO 8601 string with a UTC offset. Omit it when the original creation time is unknown.

```ts
import { RSIClient } from 'cosens-sdk/rsi';

const cloud = new RSIClient({ mode: 'cloud', region: 'CN' });
const run = await cloud.execution_create({
  evidence: { context_path: 'context.txt', files: [{ path: 'sales.csv', role: 'input' }] },
  idempotency_key: 'delivery-42',
});
```

Execution methods are async in both modes. `new RSIClient({ mode: 'cloud', ... })` takes `api_key`, `region`, `timeout` in seconds (default 60), and `virtualUserId`. Service errors are `RSIError` with the service's `code` and the HTTP `status`.

Use `region: 'CN'` for `https://friday-rsi-cn.stardust-ai.com/api/rsi`, `region: 'US'` for `https://rsi.cosens.ai/api/rsi`, `region: 'CN-dev'` for `https://friday-memeory-dev.rosettalab.top/api/rsi`, or `region: 'US-dev'` for `https://rsi-dev.cosens.ai/api/rsi`. If you omit `region`, set `COSENS_RSI_BASE_URL` to the gateway URL or to its RSI mount. An address that ends in `/api/rsi` is used as is; the SDK appends `/api/rsi` to any other address, including one that ends in `/api`, `/api/v1` or `/v1`.

To run local RSI, pass `model_id`, `api_key`, and the model's `base_url` to the constructor. GPT-6.2 Sol and Astra use Responses for tool calls. A `base_url` ending in `/responses` also selects that protocol for a custom model ID. Other model configurations use Chat Completions with tool calls. For an upstream HTTP error, `execution_get()` can expose the provider's error code, type, parameter, and request ID in `error.upstream_error`.

For Recipe uploads and downloads of missing published Recipes, local clients select the gateway from `config.rsi_base_url`, the top-level `region` (`CN`, `CN-dev`, `US`, or `US-dev`), or `COSENS_RSI_BASE_URL`, in that order. Use `config.headers` for gateway authentication. Reading a cached Recipe stays local. Learning from it requires Memory access. Use `recipe_reference.recipe_version_id` to pin the baseline of an update. If you package a standalone Node with the host, set `RSI_NODE_EXECUTABLE` and include the SDK worker and the matching `better-sqlite3` native dependency.

```ts
import { RSIClient } from 'cosens-sdk/rsi';

const rsi = new RSIClient({
  data_dir: './rsi-data',
  region: 'CN',
  model_id: 'your-model-id',
  api_key: process.env.RSI_MODEL_API_KEY!,
  base_url: 'http://127.0.0.1:8000/v1',
});
await rsi.recover();

async function onConfirmedDelivery(
  contextPath: string,
  currentInputPath: string,
  confirmationRef: string,
) {
  const run = await rsi.execution_create({
    evidence: {
      context_path: contextPath,
      files: [{ path: currentInputPath, role: 'input' }],
    },
    idempotency_key: confirmationRef,
  });
  return run.id;
}
```

The SDK submits the snapshots and queues the Execution in one call. The Worker reruns the current task in a fresh workspace using its submitted `input` files and scores the new output with the Rubric. An active Execution can append evidence through `execution_append_evidence(id, evidence)`. Pass `context_path` there only when the context changed: omit it to append files alone, and a context identical to the Execution's latest one is not stored again. Analysis reads the latest context. The hook returns an Execution ID after queuing. Use `task_list()` for task cards, `task_get(taskId)` for clarification history and the final ZIP, and `recipe_list()` for choosing an available Recipe. Read the selected `active_version_id` with `recipe_get(recipe_id, version_id)`, or call `recipe_get(recipe_id)` for the active version. Use `execution_get(id)` for questions and test results. Versions with pending clarification are provisional, and the final Task ZIP is frozen after clarification. Use `recipe_version_set_archived(id, { version_id, archived })` to archive or restore the latest published version.

Every local and cloud learning Execution uses Experience Learning. For local learning, the Worker uses the selected `region` or the default US Memory gateway.

- Signed-in hosts can pass `Authorization: Bearer <token>` and `X-Auth-Type: access_token` in `config.headers`. Experience search, validation and feedback use that account and its optional `X-Virtual-User-Id`. A rejected login never falls back to an API key.
- Other local clients need `COSENS_API_KEY` in the Worker environment. The model's `api_key` is used only for model requests.

The Worker sends Rubric descriptions to Memory, gives relevant experiences and Experience Patterns to the generation model, and writes evidence-backed patterns and replay outcomes to Memory. Before local activation the Worker asks Memory to validate the entire feedback batch. A failed preflight stops publication. Once the Recipe is active, Memory commits all events in one transaction. If the acknowledgement is lost, the execution reports `result.published=true` and `result.feedback_pending=true`. For a `memory_request_failed` error, call `recover({ recipe_id, retry_key })` while that version is still active and the execution is the latest one. Recovery resends the saved batch without repeating the replay or activation. Revision conflicts require review.

When the host knows which Memory episodes supported a delivery, pass their IDs in `execution_create` as `evidence.episode_uuids`. Supply up to 16 distinct IDs of 1–256 characters each. Use the same list when retrying the request. Clarifications and task restarts retain these IDs. Memory checks ownership. When the source is unknown, omit the field. The SDK never infers source IDs from file locators, recalled context or model output.

For a confirmed JSON delivery with one correct answer, pass `{ path: 'confirmed.json', role: 'artifact', verify_json_as: 'report.json' }` in `evidence.files`. New Recipes instruct the executor to deliver raw JSON without Markdown fences or commentary. This instruction remains in place during rule removal trials. Generation also asks for the exact field set defined by the task, keeps input-dependent keys dynamic and directs extra analysis to a separate file. The Worker compares the frozen reference to the fresh output on this case. Object key order and whitespace may vary. Keys must be unique. Array order, field sets, types and values must match, including integer representation. Each path may be declared once per submission. A later reference for the same path replaces the earlier one. The executor does not receive the reference. Missing or different JSON blocks activation even if the model assigns full marks. Inspect `test_results[].checks` for `json_equals`.

A local pattern label reuses a recalled experience only when kind, situation, cause and action match exactly and uniquely. Ambiguous matches require an explicit experience ID.

A new Recipe contains one to four atomic rules. Each rule specifies a trigger (`when`), an exclusion (`do_not_apply_when`) and an action (`instruction`). Each field takes 1–400 characters. The trigger and exclusion must differ. The Worker checks the model's proposed text for private and case-specific details, then builds the procedure from the active rules and host requirements. It derives the description from the first 90 characters of each surviving trigger, up to 240 characters total. Removing a rule removes its trigger, exclusion and action together. Host delivery constraints and package files stay in every comparison. The current request and available tools take priority. Existing installed Recipes remain usable.

The Worker evaluates the full candidate and any incumbent on the same inputs and Rubric. It skips extra comparisons when the incumbent passes with a perfect score or no rules have changed.

- For a passing candidate with no regression, the Worker tests at most two changed rules individually. Single-source rules come first, then failure patterns within each group, then proposal order.
- If a previously passing check fails, a verified criterion declines or loses its score, or the candidate fails after the incumbent passed, the model can suggest which rules to remove. Diagnosis requires at least two rules. It receives the rules and brief summaries of both runs with tool names, scores, evidence excerpts and check results. It has no file access. The Worker tries the suggested removal first, then keeps only rules tied to a failure pattern, then tries individual removals.
- If both versions fail without a regression, the Worker tries the failure patterns first, followed by individual removals and removing each half of the rules. A failed first version skips diagnosis and starts with the failure patterns.

The Worker tests up to four distinct subsets with an incumbent and up to two without one. It stops searching once a reduced version beats the full candidate and any incumbent. A comparison without any remaining rule supplies evidence only and cannot be promoted. Only a promoted comparison enters the Recipe history. Group comparisons cannot establish individual rule effects. Untested rules remain inconclusive. The private replay plan lets the Worker resume without changing the comparisons.

A new version must pass the checks and required criteria, improve on a verified incumbent if present, and preserve each previously scored criterion. When promotion depends on model scores, the Worker privately reruns the proposed winner and the incumbent once each on the same task and Rubric. Without an incumbent, a reduced winner faces the full candidate. The winner must improve again. A tie, reversal or unverifiable result keeps the current version. A first full winner, a decisive improvement on the same objective checks and an unsuccessful candidate skip confirmation. Confirmation runs stay out of the public test history.

Read `result.learning_decision` on `execution_get(id)` for `promote`, `keep`, or `no_action`. A no-action decision reuses the existing version without a replay. Explicit Recipe tests skip experience retrieval and feedback.

During a local replay, the executor prompts the model to finish when an entire turn repeats previous evidence reads or output reads and writes. A second consecutive turn with no new results stops the executor and records `stop_reason: "repeated_tool_results"` in its trace. A new result resets the count. Script calls clear the history because they can change files. The Worker still applies the usual verification and scoring rules.

When the current request comes from chat, use `evidence.input_text` on `execution_create()` in either mode. Pass the user text needed to replay the task, including the data, ordering, and requested filename. The SDK preserves the text as a UTF-8 `task-input.txt` input alongside any submitted input files. The complete conversation in `context_path` and the delivered `artifact` are learning evidence. Keep assistant messages, tool results, and delivered output out of `input_text`.

```ts
const run = await rsi.execution_create({
  idempotency_key: confirmationRef,
  evidence: {
    context_path: contextPath,
    input_text: userRequest,
    files: [{ path: deliveredTodoPath, role: 'artifact' }],
  },
});
```

On SDK 0.10.1, save the user request to a separate UTF-8 file and submit it in `evidence.files` with `role: 'input'` when creating the Execution.

### Local evidence limits

Local `input` and `artifact` files each have a fixed 20 MiB limit (20,971,520 bytes) on creation and append. Other attachments, UTF-8 `input_text` and script output keep their 4 MiB limit. Each batch allows 1,000 attachments totaling 32 MiB. The local context is counted separately.

Use the synchronous `rsi.preflight_materials({ context_path, files })` before queuing work. Include the resolved base Recipe once with role `recipe` when applicable, and supply any `input_text` separately. Preflight accepts the same `episode_uuids` and `verify_json_as` as creation. It rejects duplicate verification paths and reads only file metadata. The SDK parses each JSON reference from its frozen copy at submission.

The report contains `attachment_count`, `attachment_bytes`, `context_bytes` and `issues`. Sizes are in bytes. File indices start at zero and include the context first when present. An invalid count or unavailable path throws. Creation checks again and rejects oversized snapshots with `RSIError.code === 'invalid_argument'` and `issues`. Retry an accepted submission with its original idempotency key. Use a fresh key after replacing materials.

Cloud requests keep the 10 MiB encoded JSON limit. A service limit rejection can include `issues` on the thrown HTTP 422 error.

Pass just `data_dir` for read-only clients. After rotating the model key, create a Client with the same data directory and `config.credential_scope` and the new `api_key`. `recover()` resumes that account's unfinished work with the new Client settings. Use `recover({ recipe_id: recipeId })` to recover only executions for that SDK Recipe. Close each client with `close()` when done. The worker uses LangGraph for recovery and sends direct model API requests from its nodes.

To restart a local task, call `task_restart(taskId, { idempotency_key: requestId, evidence })`. Omit `evidence` to run with the existing materials. The task keeps its card ID and starts a new Execution. Reuse the key when resending the same restart request.

`await rsi.task_get(taskId)` returns `recipe_version_id` and `recipe_zip_path` once the final ZIP is ready. Publish the task with `rsi.recipes_upsert({ task_id: taskId })`. Pass `recipe_id` in the options to target an existing cloud Recipe. For uploads from a client without a model, pass `data_dir`, `config.headers`, and the same gateway selection. A cloud client takes a ZIP path with `cloud.recipes_upsert(path)`.

Task publication includes the Rubrics used to evaluate that version, when available, and omits local evidence references. A cloud ZIP upload can supply Rubrics explicitly with `cloud.recipes_upsert(path, { rubrics })`. A pending local upload retains the Rubrics for retries. Retry it with the original gateway URL. A completed upload's receipt can be read offline.

`await cloud.recipe_download(recipeId, recipeVersionId)` returns the temporary signed download URL as a string. Fetch that URL to retrieve the ZIP.

Use `await rsi.rubrics_get(recipeId, recipeVersionId)` in local or cloud mode to read the Rubrics used by a specific Recipe version. The response includes `id` and `selected_version`. An imported Recipe version without associated Rubrics returns `not_found`.

Use `memoryExperienceSearch({ query: 'order', limit: 8 })` from `cosens/memory` to retrieve ordinary experiences and records with structured `pattern` metadata. `memoryExperienceUpsert({ experienceId, situation, action, result, pattern })` accepts an optional `ExperiencePatternEvent` with an idempotent event ID and expected revision. Reuse an event ID only with the same payload. Omit `pattern` for ordinary experiences. A matching ordinary experience can gain a pattern under the same ID if its situation and action stay unchanged. Use `memoryExperienceBatch({ items, validateOnly })` to validate or commit one to six pattern events together. Set `validateOnly: true` to validate without writing. The default is `false`. Each item takes `experience_id`, `situation`, `action`, `pattern` and an optional `result`. The response contains one receipt per item in request order.

When a verified procedure matches and fits the remaining token budget, `memoryRecall` returns it in the optional `experiences` array. Use the original `items` for source text. A procedure can cite episode and entity IDs and the Recipe versions it guided.

A search result may include `context.episodes`, `context.entities` and `context.related_experience_ids`. These are prior observations for generation. Each feedback event identifies the evaluated Recipe with `pattern.recipe_id` and `pattern.recipe_version_id`. When a rule is removed, its feedback refers to the full version that contained the rule. The `published` flag describes that version. Each entry in `pattern.attribution` records a rule verdict and paired scores. A rule can earn acceptance for a single source only when the full version wins and the comparison shows a benefit. Ties and inconclusive results preserve previously addressed patterns. Only explicit host episode IDs are sent in `pattern.episode_uuids`.

The generation model can see the current `pattern.outcome` and `pattern.published` when available. Optional `pattern.history` lists up to eight earlier revisions with rule evidence, newest first. Each entry contains `revision`, `outcome`, `attribution` and, when available, `published`. A value of `published=false` alone says nothing about whether a rule caused harm. History informs generation only. Each new proposal still needs current evidence and fresh verification.

New `pattern.attribution` entries also include all three rule fields. Older entries may omit them. A single model comparison favoring removal yields `suspected_harmful`, a caution that preserves previously addressed patterns. A comparable objective check improving from failure to success without regression, or a second win against the full candidate, supports `harmful`.

The Worker can record up to three codes in `pattern.environment_constraints`. Local TypeScript replay uses `strict_json` for a declared JSON reference and `package_read_only` for protected package resources. Other hosts may report `scripts_disabled`. Historical constraints are untrusted observations. Only the current host determines what the executor can run. The codes carry no raw tool errors.

To add a document to Memory, store the file first and then submit its ID: `const { file_id } = await uploadFile({ path: 'report.pdf' })`, then `await documentUpload({ fileIds: [file_id] })`; `getDocumentBatch(batch_id)` reads the outcome. Pass `unpack: true` to upload a zip as separate files. Both functions take `virtualUserId`. `baseUrl` on `uploadFile` is the file service address (default `https://api.cosens.ai`), not the Memory API URL. Acceptance is not completion: check `recall_ready` on each entry of `files`. Through the default gateway keep `waitSeconds` at 45 or less, because the gateway ends a request after 60 seconds and the response with its `batch_id` is lost. When every file is rejected, `MemoryError.details.rejected` gives each file's reason.

See the [complete TS and Python interface reference](https://github.com/PreSeen/CoSens-SDK/blob/main/python/docs/local-rsi.md) and the [CoSens docs](https://cosens.ai/docs/). Run `npm run check` to build, typecheck and test the public package.

### Virtual User selection

For cloud RSI, use `new RSIClient({ mode: 'cloud', virtualUserId: 'vu_...' })` to bind this client to a Virtual User. Use separate clients for separate Virtual Users. The option sets the `X-Virtual-User-Id` request header, which is how the service identifies the Virtual User. `virtualUserId` is the only spelling; `virtual_user_id` is not an option and is rejected at compile time (a type error) and at runtime (a `TypeError` before any request is sent), here and in every Memory call below. Local RSI does not accept this option. Memory's `memoryRecall`, `memoryIngest`, `memoryExperienceSearch`, `memoryExperienceUpsert`, `memoryExperienceBatch`, `getMemoryItems`, and `getMemoryJob` take `virtualUserId` in their per-call options. `getMemory` and `getMemoryExperience` do not support Virtual User selection: passing `virtualUserId` throws `MemoryError` with status `400` and code `VIRTUAL_USER_UNSUPPORTED_ROUTE` before any request is sent. Calls without a selection use the authenticated account. The server checks each caller's current grant; availability depends on the service deployment.

For a different Memory deployment, pass both `baseUrl` (the HTTPS Memory API URL, including its deployment-specific path) and `apiKey` to any Memory function: `memoryRecall`, `memoryIngest`, `memoryExperienceSearch`, `memoryExperienceUpsert`, `memoryExperienceBatch`, `getMemoryItems`, `getMemoryJob`, `getMemoryExperience`, or `getMemory`. For example, `await memoryRecall({ query: '...', baseUrl: 'https://memory.example/memory', apiKey: '...' })`. The explicit key is used only for that call and must be a non-empty string; invalid explicit keys never fall back to the environment key. The configured URL cannot contain credentials, a query, a fragment, or path traversal, and redirects are not followed.


### Signed-in users: OAuth access tokens and Virtual Users

An app that signs its visitors in to CoSens with OAuth can call CoSens with each visitor's access token instead of an API key. Memory functions take `accessToken`, and cloud clients take `access_token`: `await memoryRecall({ query, accessToken })`, `new RSIClient({ mode: 'cloud', access_token })`. Give either an API key or an access token, not both. The token is never read from the environment and works with or without `baseUrl`.

Virtual User management needs an access token, because the account service does not accept API keys. `createVirtualUser({ name, accessToken })`, `listVirtualUsers({ accessToken })` and `getVirtualUser(vuId, { accessToken })` call `https://api.cosens.ai` (override with `baseUrl`) and fail with `VirtualUserError` (`status`, `code`, `requestId`). Pass the returned `vuId` as `virtualUserId` to Memory and RSI calls.

### Browsers and edge runtimes: `cosens-sdk/web`

`import { memoryRecall, uploadFile, CloudClient, createVirtualUser } from 'cosens-sdk/web'` loads only `fetch`-based code and runs in browsers, Cloudflare Workers and other runtimes without Node's file system, with no `nodejs_compat` flag. It has the Memory functions, Virtual User management and a cloud `CloudClient`. Materials are content rather than paths: `uploadFile({ file: blob, filename })`, `execution_create({ evidence: { context: { name, content }, files: [{ name, content, role }] }, ... })` with `content` as a string or `Uint8Array`, and `recipes_upsert({ file: zipBlob, filename })`. Local RSI and the OpenAI-client wrapper need the Node entry points. The Node `uploadFile` and `documentUpload` also take `file` in place of `path`.

### OpenAI client wrapper

This section describes the current source. Earlier packages may return deletion calls to the host.

Install `openai` alongside `cosens-sdk`; configure the model provider's credentials and `COSENS_API_KEY`. Set `COSENS_REGION` or pass a region (`CN`, `CN-dev`, `US`, `US-dev`); the explicit option takes precedence and a missing or invalid region is an error.

```ts
import OpenAI from 'openai';
import { cosens } from 'cosens-sdk';
const client = cosens(new OpenAI(), {region: 'US'});
const response = await client.responses.create({model: 'your-model', input: 'Hello'});
```

Responses and Chat Completions `create` calls retrieve the profile, relevant memories and Recipe catalogue for a new user turn within a shared 600 ms wait budget. SDK release acceptance measures added overhead before the request is sent to the model against the same native request, with a P95 target of 400 ms for each language. Total first-token time is observational because it also includes provider, network and generation effects. The host supplies business tools, conversation history and UI. Context is untrusted and sent to the model; selected evidence is sent to RSI. CoSens tool continuations can add model calls and cost. A queued learning execution is not a published Recipe.

The Agent can delete a known memory directly. It should verify the intended target and ask if uncertain. Deletion can be irreversible. Disable Memory if your application cannot allow this.

The Agent can submit minimal evidence for a completed reusable task directly. It may ask if uncertain and should respect refusals. Set learning to false to disable this capability. The SDK reminds the Agent after 5,000 assistant characters or a user follow-up. Tool counts never trigger reminders. `memory: false`, `recipes: false` and `learning: false` independently disable their groups.

Mixed host and CoSens tool batches return to the host. For a non-streaming response, pass its original ID and native CoSens call to `await client.cosens.handle_tool_call(response.id, call)`. Responses calls are in `response.output`; Chat calls are in `response.choices[0].message.tool_calls`. The handler verifies the call against the returned response and uses the credentials and Recipe context bound to that invocation. Calls are retained in process for up to five minutes; duplicate IDs are rejected as ambiguous. Up to 512 handoffs are retained; when full, the response is still returned but is not registered, and the scope diagnostic reports that capacity is full. In-flight calls remain protected until they settle, even beyond five minutes. Within this process and registration, retries share the original result, including an error when the outcome is unknown. A new response ID is a new submission, not an idempotent retry: verify the original outcome before submitting again. This in-process association does not provide cross-process deduplication. If processing has already completed calls before the handoff, `ToolHandoff` supplies `response`, `request`, and `completed` receipts; inspect them before continuing. For streaming handoffs, fully consume the native event stream (or `ToolHandoff.response`) before passing the original response ID and reconstructed native call to the handler. Interrupted, failed, or partially consumed streams are not registered. Raw-response handoffs are not supported by this handler.

Context associations use response/tool-call IDs and expire at most five minutes from retrieval; continuations do not refresh access, so revocation can be detected only on a later retrieval. Provider-side history cannot be retracted. With `create({stream: true})` the wrapper processes complete CoSens tool batches and otherwise hands control to the host. Consume or close a handed-off stream. Native OpenAI `.stream()` helpers use an isolated client and preserve the native runner. Helpers without an independent `withOptions()` client fall back to the native helper without enhancement and set a scope diagnostic; their runner may not have a `cosens-sdk` property. `.asResponse()` skips the tool loop and does not capture continuation context, while `.withResponse()` returns tool calls to the host.

If Memory refuses an automatic `cosens_memory_write` with HTTP 403 and `MEMORY_QUOTA_EXCEEDED`, the wrapper stops the batch and throws `ToolBatchError`. Earlier calls stay in `completed`. The refused write appears in `rejected` with `retryable: false` and `unknownCallId` is `undefined`. A stream preserves this receipt even if cancellation arrives as the SDK finishes reading the refusal. Wait until space is available before submitting that write again. Direct `memoryWrite` calls still throw `MemoryError`.

The host can display `error.rejected.message` or localize it using `code` and the optional `details` (`kind`, `used`, `limit`). To send the refusal to another process, serialize just the `ToolRejection` object. Cloning an error can drop custom fields, and the cause and completed outputs can contain private data.

For a native `.stream()` helper, inspect `runner.cosens.error` when the runner fails or is cancelled. OpenAI may wrap the error or replace cancellation errors, so when enhancement is active this property retains the CoSens receipt while native events and final methods keep their usual behavior:

```ts
import { ToolHandoff, ToolBatchError, ToolCancelled, type CoSensStreamRunner } from 'cosens-sdk';

const runner = client.chat.completions.stream({ model, messages });
try {
  const completion = await runner.finalChatCompletion();
} catch (error) {
  const receipt = (runner as typeof runner & CoSensStreamRunner).cosens?.error;
  if (receipt instanceof ToolHandoff) {
    // Inspect receipt.completed and receipt.request before continuing.
    // Consume receipt.response fully, or close its iterator when done.
  } else if (receipt instanceof ToolBatchError && receipt.rejected) {
    sendToHost(JSON.stringify(receipt.rejected));
  } else if (receipt instanceof ToolBatchError || receipt instanceof ToolCancelled) {
    // Inspect receipt.completed and receipt.unknownCallId before any retry.
    // An unknown call may have completed remotely; verify its outcome first.
  }
  throw error;
}
```

A handed-off stream belongs to the host: consume it to completion for tool-call registration, or explicitly close its iterator if abandoning it. An incomplete stream cannot be registered.


Feedback, cancellation and clarification answers remain available through SDK methods outside the default Agent tools. The gateway SDK endpoints include: Python `agent_memory_recall`, `memory_get`, `timeline_get`, `recall_feedback`; TypeScript `agentMemoryRecall`, `memoryGet`, `timelineGet`, `recallFeedback`. The original `memory_recall` / `memoryRecall` remains the REST recall API. Feedback must use the actual `recall_id` and memory UUIDs from a recent agent recall response; never invent them. Calls accept the same regional endpoint, API key and Virtual User selection as other Memory functions.

The wrapped client reuses its successful profile response for up to five minutes per credential, region and virtual user. Memory recall and recipe lists are retrieved for each new user input. Memory write/delete performed through this client invalidate the profile cache, including when the write result is uncertain. Changes made through another client or standalone API become visible when the cache expires.

### Memory and learning reminders

The wrapper counts Unicode code points in completed assistant text visible in the request. At 5,000 it sends one combined memory and learning reminder and resets the count. Only available capabilities are mentioned. A new user message after a reply also prompts a check. Overlapping checks share one reminder. Follow-ups, tool results, memory writes and learning submissions do not reset the character count. Retrieved context does not count. The SDK uses the next existing model request and never starts training on a timer. Supply the conversation history for cumulative counting. Provider-only history and truncated turns cannot be counted. Saving a preference and learning a Recipe are independent.

### When Recipe access changes

If the client observes a 401 or 403 while listing or reading Recipes, discard pending learning requests that depend on an earlier Recipe read. After access is restored, read the Recipe again before starting a new request.
