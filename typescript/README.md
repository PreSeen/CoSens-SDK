# CoSens TypeScript RSI SDK

Use Node.js 22.12 or later. The package name is `cosens`. To use this checkout before a registry release, build a tarball from the official [CoSens-SDK repository](https://github.com/PreSeen/CoSens-SDK):

```sh
# From the repository root
cd typescript
npm ci
npm pack
```

In your Agent project, run `npm install /absolute/path/to/cosens-VERSION.tgz`, replacing the path with the tarball printed by `npm pack`. Only use `npm install cosens` after verifying that the package on npm links to the official repository.

The package is an ES module. CommonJS code can load it with `require('cosens/rsi')`, which Node.js supports for ES modules from 22.12. The entry points are `cosens` (everything), `cosens/rsi` and `cosens/memory`.

Set a key from the CoSens Console for this terminal session. Keep it out of source files and shell history.

```bash
# Bash or Zsh on macOS or Linux
printf 'CoSens API key: '
read -r -s COSENS_API_KEY
printf '\n'
export COSENS_API_KEY
```

```powershell
# Windows PowerShell
$secret = Read-Host 'CoSens API key' -AsSecureString
$env:COSENS_API_KEY = [System.Net.NetworkCredential]::new('', $secret).Password
```

Choose the region for your account. For US accounts, a read-only check is

```ts
import { RSIClient } from 'cosens/rsi';

const client = new RSIClient({mode: 'cloud', region: 'US'});
try {
  console.log((await client.recipe_list()).length);
} finally {
  client.close();
}
```

Cloud mode is the default. The client uses `COSENS_API_KEY` for authentication and uploads the supplied `evidence` and optional `recipe_reference`. Cloud `execution_create` and `execution_append_evidence` both forward an optional `evidence.created_at` ISO 8601 string with a UTC offset. Omit it when the original creation time is unknown.

```ts
import { RSIClient } from 'cosens/rsi';

const cloud = new RSIClient({ mode: 'cloud', region: 'CN' });
const run = await cloud.execution_create({
  evidence: { context_path: 'context.txt', files: [{ path: 'sales.csv', role: 'input' }] },
  idempotency_key: 'delivery-42',
});
```

Execution methods are async in both modes. `new RSIClient({ mode: 'cloud', ... })` takes `api_key`, `region`, `timeout` in seconds (default 60), and `virtualUserId`. Service errors are `RSIError` with the service's `code` and the HTTP `status`.

Use `region: 'CN'` for `https://friday-rsi-cn.stardust-ai.com/api/rsi`, `region: 'US'` for `https://rsi.cosens.ai/api/rsi`, `region: 'CN-dev'` for `https://friday-memeory-dev.rosettalab.top/api/rsi`, or `region: 'US-dev'` for `https://rsi-dev.cosens.ai/api/rsi`. If you omit `region`, set `COSENS_RSI_BASE_URL` to the gateway URL or to its RSI mount. An address that ends in `/api/rsi` is used as is; the SDK appends `/api/rsi` to any other address, including one that ends in `/api`, `/api/v1` or `/v1`.

To run local RSI, pass `model_id`, `api_key`, and the model's `base_url` to the constructor. GPT-6.2 Sol and Astra use Responses for tool calls. A `base_url` ending in `/responses` also selects that protocol for a custom model ID. Other model configurations use Chat Completions with tool calls. For an upstream HTTP error, `execution_get()` can expose the provider's error code, type, parameter, and request ID in `error.upstream_error`.

For Recipe uploads and downloads of missing published Recipes, local clients select the gateway from `config.rsi_base_url`, the top-level `region` (`CN`, `CN-dev`, `US`, or `US-dev`), or `COSENS_RSI_BASE_URL`, in that order. Use `config.headers` for gateway authentication. Local reads and updates with a cached Recipe require no gateway address. Use `recipe_reference.recipe_version_id` to pin the baseline of an update. If you package a standalone Node with the host, set `RSI_NODE_EXECUTABLE` and include the SDK worker and the matching `better-sqlite3` native dependency.

```ts
import { RSIClient } from 'cosens/rsi';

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

The SDK submits the snapshots and queues the Execution in one call. The Worker reruns the current task in a fresh workspace using its submitted `input` files and scores the new output with the Rubric. An active Execution can append evidence through `execution_append_evidence(id, evidence)`. Pass `context_path` there only when the context changed: omit it to append files alone, and a context identical to the Execution's latest one is not stored again. Analysis reads the latest context. The hook returns an Execution ID after queuing. Use `task_list()` for task cards, `task_get(taskId)` for clarification history and the final ZIP, and `recipe_list()` for choosing an available Recipe. Read the selected `active_version_id` with `recipe_get(recipe_id, version_id)`, or call `recipe_get(recipe_id)` for the active version. Use `execution_get(id)` for questions and test results. The SDK activates the new version after one replay regardless of score. Versions with pending clarification are provisional, and the final Task ZIP is frozen after clarification. Use `recipe_version_set_archived(id, { version_id, archived })` to archive or restore the latest published version.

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

Use the synchronous `rsi.preflight_materials({ context_path, files })` before queuing work. Include the resolved base Recipe once with role `recipe` when applicable, and supply any `input_text` separately. The check reads file metadata without creating a snapshot or an execution.

The report contains `attachment_count`, `attachment_bytes`, `context_bytes` and `issues`. Sizes are in bytes. File indices start at zero and include the context first when present. An invalid count or unavailable path throws. Creation checks again and rejects oversized snapshots with `RSIError.code === 'invalid_argument'` and `issues`. Retry an accepted submission with its original idempotency key. Use a fresh key after replacing materials.

Cloud requests keep the 10 MiB encoded JSON limit. A service limit rejection can include `issues` on the thrown HTTP 422 error.

Pass just `data_dir` for read-only clients. After rotating the model key, create a Client with the same data directory and `config.credential_scope` and the new `api_key`. `recover()` resumes that account's unfinished work with the new Client settings. Use `recover({ recipe_id: recipeId })` to recover only executions for that SDK Recipe. Close each client with `close()` when done. The worker uses LangGraph for recovery and sends direct model API requests from its nodes.

To restart a local task, call `task_restart(taskId, { idempotency_key: requestId, evidence })`. Omit `evidence` to run with the existing materials. The task keeps its card ID and starts a new Execution. Reuse the key when resending the same restart request.

`await rsi.task_get(taskId)` returns `recipe_version_id` and `recipe_zip_path` once the final ZIP is ready. Publish the task with `rsi.recipes_upsert({ task_id: taskId })`. Pass `recipe_id` in the options to target an existing cloud Recipe. For uploads from a client without a model, pass `data_dir`, `config.headers`, and the same gateway selection. A cloud client takes a ZIP path with `cloud.recipes_upsert(path)`.

Task publication includes the Rubrics used to evaluate that version, when available, and omits local evidence references. A cloud ZIP upload can supply Rubrics explicitly with `cloud.recipes_upsert(path, { rubrics })`. A pending local upload retains the Rubrics for retries. Retry it with the original gateway URL. A completed upload's receipt can be read offline.

`await cloud.recipe_download(recipeId, recipeVersionId)` returns the temporary signed download URL as a string. Fetch that URL to retrieve the ZIP.

Use `await rsi.rubrics_get(recipeId, recipeVersionId)` in local or cloud mode to read the Rubrics used by a specific Recipe version. The response includes `id` and `selected_version`. An imported Recipe version without associated Rubrics returns `not_found`.

To add a document to Memory, store the file first and then submit its ID: `const { file_id } = await uploadFile({ path: 'report.pdf' })`, then `await documentUpload({ fileIds: [file_id] })`; `getDocumentBatch(batch_id)` reads the outcome. Pass `unpack: true` to upload a zip as separate files. Both functions take `virtualUserId`. `baseUrl` on `uploadFile` is the file service address (default `https://api.cosens.ai`), not the Memory API URL. Acceptance is not completion: check `recall_ready` on each entry of `files`. Through the default gateway keep `waitSeconds` at 45 or less, because the gateway ends a request after 60 seconds and the response with its `batch_id` is lost. When every file is rejected, `MemoryError.details.rejected` gives each file's reason.

See the [complete TS and Python interface reference](https://github.com/PreSeen/CoSens-SDK/blob/main/python/docs/local-rsi.md) and the [CoSens docs](https://cosens.ai/docs/). Run `npm run check` to build, typecheck and test the public package.

### Virtual User selection

For cloud RSI, use `new RSIClient({ mode: 'cloud', virtualUserId: 'vu_...' })` to bind this client to a Virtual User. Use separate clients for separate Virtual Users. The option sets the `X-Virtual-User-Id` request header, which is how the service identifies the Virtual User. `virtualUserId` is the only spelling; `virtual_user_id` is not an option and is rejected at compile time (a type error) and at runtime (a `TypeError` before any request is sent), here and in every Memory call below. Local RSI does not accept this option. Memory's `userGet`, `memoryRecall`, `memoryIngest`, `getMemoryItems`, and `getMemoryJob` take `virtualUserId` in their per-call options. `getMemory` and `getMemoryExperience` do not support Virtual User selection and reject it. Calls without a selection use the authenticated account. The server checks each caller's current grant; availability depends on the service deployment.

Use `await userGet()` for the selected user's profile. It excludes private memories by default; pass `includePrivate: true` to include them, or `query: "..."` to focus the profile request.

For a different Memory deployment, pass both `baseUrl` (the HTTPS Memory API URL, including its deployment-specific path) and `apiKey` to any Memory function: `userGet`, `memoryRecall`, `memoryIngest`, `getMemoryItems`, `getMemoryJob`, `getMemoryExperience`, or `getMemory`. For example, `await memoryRecall({ query: '...', baseUrl: 'https://memory.example/memory', apiKey: '...' })`. The explicit key is used only for that call and must be a non-empty string; invalid explicit keys never fall back to the environment key. The configured URL cannot contain credentials, a query, a fragment, or path traversal, and redirects are not followed.

To ingest a document in one call, use `await documentUpload({path: "report.pdf"})` or `await documentUpload({fileId: "file_..."})`. When using a custom Memory `baseUrl`, a path also requires the same region’s `fileBaseUrl` and the explicit `apiKey`. The result is a batch: use `getDocumentBatch` to check processing and `recall_ready`.

If submission fails after uploading a path, the original error carries `fileId` and `submissionStatus: "unknown"`; check the service before retrying. Abort remains an `AbortError`, and the file is not deleted automatically.

If the file upload response is lost or the upload is aborted, the original error has `uploadStatus: "unknown"` and no file ID can be supplied. Do not assume the file was not stored. The SDK does not retry or delete it.


Configure `cosens(client, {resolveDocument: resolver, fileBaseUrl: "https://your-region-file-service"})` to enable the Agent document tool. The resolver receives an opaque reference and returns a host-authorized local path (or `undefined` to deny); it may be async. Never resolve arbitrary model-provided paths. Supply the file service endpoint for the same configured region. The model must obtain the reference from the host and the user must ask to upload. Accepted processing is not necessarily searchable; check `recall_ready`.

The host must verify authorization for the file upload in the current request before resolving the reference. An opaque reference alone does not prove user consent. Use a request-scoped resolver or closure when authorization depends on request context.


### OpenAI client wrapper

Install `openai` alongside `cosens`; configure the model provider's credentials and `COSENS_API_KEY`. Set `COSENS_REGION` or pass a region (`CN`, `CN-dev`, `US`, `US-dev`); the explicit option takes precedence and a missing or invalid region is an error.

```ts
import OpenAI from 'openai';
import { cosens } from 'cosens';
const client = cosens(new OpenAI(), {region: 'US'});
const response = await client.responses.create({model: 'your-model', input: 'Hello'});
```

Responses and Chat Completions `create` calls retrieve the profile, relevant memories and Recipe catalogue for a new user turn within a shared 200 ms wait budget. The host supplies business tools, conversation history and UI. Context is untrusted and sent to the model; selected evidence is sent to RSI. CoSens tool continuations can add model calls and cost. A queued learning execution is not a published Recipe.

Memory deletion always returns to the host. Verify an explicit user request for the exact target before calling `client.cosens.handle_tool_call`. Never forward unreviewed deletions automatically.

The Agent decides whether to invite learning and should submit only after explicit user consent. The SDK submits learning evidence only if the host callback `beforeLearn` returns the boolean true after verifying explicit consent for that evidence. Without the callback the SDK returns the tool request to the host. To approve a returned call, use `await client.cosens.handle_tool_call(response.id, call, approve)` with a trusted confirmation function. A configured client callback takes precedence. Never infer approval from model text. Model instructions alone cannot guarantee correct consent handling. `memory: false`, `recipes: false` and `learning: false` independently disable their groups.

Mixed host and CoSens tool batches return to the host. For a non-streaming response, pass its original ID and native CoSens call to `await client.cosens.handle_tool_call(response.id, call)`. Responses calls are in `response.output`; Chat calls are in `response.choices[0].message.tool_calls`. The handler verifies the call against the returned response and uses the credentials and Recipe context bound to that invocation. Calls are retained in process for up to five minutes; duplicate IDs are rejected as ambiguous. Up to 512 handoffs are retained; when full, the response is still returned but is not registered, and the scope diagnostic reports that capacity is full. In-flight calls remain protected until they settle, even beyond five minutes. Within this process and registration, retries share the original result, including an error when the outcome is unknown. A new response ID is a new submission, not an idempotent retry: verify the original outcome before submitting again. This in-process association does not provide cross-process deduplication. If processing has already completed calls before the handoff, `ToolHandoff` supplies `response`, `request`, and `completed` receipts; inspect them before continuing. For streaming handoffs, fully consume the native event stream (or `ToolHandoff.response`) before passing the original response ID and reconstructed native call to the handler. Interrupted, failed, or partially consumed streams are not registered. Raw-response handoffs are not supported by this handler.

Context associations use response/tool-call IDs and expire at most five minutes from retrieval; continuations do not refresh access, so revocation can be detected only on a later retrieval. Provider-side history cannot be retracted. With `create({stream: true})` the wrapper processes complete CoSens tool batches and otherwise hands control to the host. Consume or close a handed-off stream. Native OpenAI `.stream()` helpers use an isolated client and preserve the native runner. Helpers without an independent `withOptions()` client fall back to the native helper without enhancement and set a scope diagnostic; their runner may not have a `cosens` property. `.asResponse()` skips the tool loop and does not capture continuation context, while `.withResponse()` returns tool calls to the host.


For a native `.stream()` helper, inspect `runner.cosens.error` when the runner fails or is cancelled. OpenAI may wrap the error or replace cancellation errors, so when enhancement is active this property retains the CoSens receipt while native events and final methods keep their usual behavior:

```ts
import { ToolHandoff, ToolBatchError, ToolCancelled, type CoSensStreamRunner } from 'cosens';

const runner = client.chat.completions.stream({ model, messages });
try {
  const completion = await runner.finalChatCompletion();
} catch (error) {
  const receipt = (runner as typeof runner & CoSensStreamRunner).cosens?.error;
  if (receipt instanceof ToolHandoff) {
    // Inspect receipt.completed and receipt.request before continuing.
    // Consume receipt.response fully, or close its iterator when done.
  } else if (receipt instanceof ToolBatchError || receipt instanceof ToolCancelled) {
    // Inspect receipt.completed and receipt.unknownCallId before any retry.
    // An unknown call may have completed remotely; verify its outcome first.
  }
  throw error;
}
```

A handed-off stream belongs to the host: consume it to completion for tool-call registration, or explicitly close its iterator if abandoning it. An incomplete stream cannot be registered.


Agent Memory calls use the gateway SDK endpoints: Python `agent_memory_recall`, `memory_get`, `timeline_get`, `recall_feedback`; TypeScript `agentMemoryRecall`, `memoryGet`, `timelineGet`, `recallFeedback`. The original `memory_recall` / `memoryRecall` remains the REST recall API. Feedback must use the actual `recall_id` and memory UUIDs from a recent agent recall response; never invent them. Calls accept the same regional endpoint, API key and Virtual User selection as other Memory functions.

The wrapped client reuses its successful profile response for up to five minutes per credential, region and virtual user. Memory recall and recipe lists are retrieved for each new user input. Memory write/delete performed through this client invalidate the profile cache, including when the write result is uncertain. Changes made through another client or standalone API become visible when the cache expires.

### Memory and learning reminders

The wrapper counts Unicode code points in completed assistant text visible in the request. At 5,000 it sends one combined memory and learning reminder and resets the count. Only available capabilities are mentioned. A new user message after a reply and every third real tool result also prompt a check. Overlapping checks share one reminder. Follow-ups, tool results, memory writes and learning submissions do not reset the character count. Retrieved context does not count. The SDK uses the next existing model request and never starts training on a timer. Supply the conversation history for cumulative counting. Provider-only history and truncated turns cannot be counted. Saving a preference does not authorize learning.

### When Recipe access changes

If the client observes a 401 or 403 while listing or reading Recipes, discard pending learning requests that depend on an earlier Recipe read. After access is restored, read the Recipe again and obtain fresh approval for a new request. A previous approval cannot be reused, even when the active version is unchanged.
