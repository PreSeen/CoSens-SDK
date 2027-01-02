# Changelog

Python (`cosens` on PyPI) and TypeScript (`cosens-sdk` on npm) are versioned separately.

## Python 0.11.23 and TypeScript 0.11.10

- When a Recipe is tested by replaying the current case, the evaluator now also reads the delivery recorded for that case and the user's feedback on it, and scores the replay's values against what the feedback accepted. Before, it recomputed from the raw inputs and could reject a result the user had accepted. A delivery without feedback carries no authority. The executor still sees only the inputs.

## Python 0.11.22

- Desktop Recipe replay restores the exact text of related earlier requests and the latest change in chronological order. Explicit task input keeps priority.
- Analysis keeps up to 32,768 characters of evidence pages, identifies overlapping reads and requests a final decision after two turns without new evidence.
- Model failures include a safe subreason and recognized finish reason when available. The executor may retry a malformed first reply once within the remaining timeout, before executing tools.

## TypeScript 0.11.9

- Recipe analysis retains pages within a shared text budget, tracks delivered character ranges and requests a final Analysis after consecutive reads without new evidence.
- Desktop replay uses the existing analysis step to select relevant earlier user turns and restores their exact text alongside the current request. Explicit input text still takes precedence.
- Model response failures expose a bounded subreason and recognized finish reason. The executor can retry one malformed initial response within the same timeout before running any tool.

## Python 0.11.21 and TypeScript 0.11.8

- New `recipe_set_archived(recipe_id, archived=...)` (TypeScript `recipe_set_archived(id, { archived })`) archives a whole Recipe or restores it. An archived Recipe leaves `recipe_list` and can no longer be used as a base for learning or tests; its versions and executions are kept. Cloud mode calls `PUT /recipes/{recipe_id}/archived`.

## TypeScript 0.11.7 and Python 0.11.20

- Recipe tests now distinguish inactive conditional criteria from missing evidence. Required branches with evidence of non-applicability no longer block promotion. Missing required scores without an explicit exemption still block it. Test reasons identify criteria that prevented verification or overruled a passing average.

## Python 0.11.19

- Desktop Recipe replay now follows the same task selection as TypeScript. Standalone creation commands reuse the preceding completed user request. Explicit `input_text` takes priority. Missing replay input produces an actionable reason and prevents publication.

## TypeScript 0.11.6

- Local RSI replay of desktop authoring sessions now uses the last completed business request when the final turn only asks to create a Recipe. Explicit `evidence.input_text` still wins. A replay without an identifiable task or usable input files reports why it cannot be verified.

## Python 0.11.18

- Local RSI uses Responses for GPT-6.2 Sol and Astra, GPT-6.3, GPT-6.3 Sol and Astra. Explicit endpoint paths take precedence. Tool calls preserve native continuation items in memory without saving them in traces.

## TypeScript 0.11.5

- Local RSI now routes GPT-6.3, GPT-6.3 Sol and GPT-6.3 Astra tool calls directly to Responses, including provider prefixes and dated variants.

## Python 0.11.17 and TypeScript 0.11.4

- Create, list and retrieve virtual users through `/api/v1/virtual-users`. Custom service URLs may include the `/api/v1` suffix.
- Local RSI no longer fails with `invalid_model_output` when a confirmed artifact is named after the deliverable the task asks for, such as `report.json`. Rules may state a file name that the user's `input_text` contains or that `verify_json_as` declares for a replay of the current case. Other learning file names are still rejected.
- TypeScript local RSI can use the signed-in account from `config.headers` for Memory experience search and feedback. Without an account token, the Worker still uses `COSENS_API_KEY`. Memory failures now include the HTTP status and a safe request ID when available.

## Python 0.11.16 and TypeScript 0.11.3

- Python and TypeScript upload Memory documents (`upload_file` / `uploadFile`, `document_upload` / `documentUpload`) to the account service's file API at `/api/v1/files` instead of `/v1/files`. Older SDK versions keep working on the old path.
- Local RSI experience learning authorizes Memory with `COSENS_API_KEY` only. An unreleased change had also sent the model `api_key` to CoSens Memory.
- Python and TypeScript RSI now expand structured tool schemas, bound repeated evidence reads, and compare up to two changed rules against the full Recipe. A passing incumbent at the score ceiling skips rule trials.
- Hosts can set `verify_json_as` on a confirmed JSON artifact to require an exact structured match during replay.
- Learning requires Memory's batch endpoint. Activation records pending feedback so a retry can deliver the same events without another model run or publication.
- Memory's `get_memory` and `get_memory_experience` (`getMemory` and `getMemoryExperience`) reject a Virtual User selection with `MemoryError` status `400` and code `VIRTUAL_USER_UNSUPPORTED_ROUTE`, instead of `ValueError` / `TypeError`.

## TypeScript 0.11.2

- The cloud `CloudClient` works in Cloudflare Workers. Every RSI call used to fail there with `service_unavailable`, because Workers refuse the fetch option `redirect: 'error'`. A redirect answer is still refused, now with the code `redirect_not_followed`.

## Python 0.11.15

- Python gives a file service reply without a `file_id` the code `invalid_response`.

## Python 0.11.14 and TypeScript 0.11.1

- Breaking: the Agent can delete a known memory directly, without host approval. Use `memory=False` in Python or `memory: false` in TypeScript to disable Memory entirely. A mistaken deletion may be irreversible.
- Eight Agent tools are enabled by default. Recall feedback, execution cancellation and clarification answers remain SDK methods. Document upload remains opt-in.
- Joint reminders follow user feedback and 5,000 completed assistant characters. Tool results do not trigger them.
- TypeScript is published on npm as `cosens-sdk`, because npm refuses the name `cosens`. Import from `cosens-sdk`, `cosens-sdk/rsi`, `cosens-sdk/memory` and `cosens-sdk/web`. It hardens cloud credential handling and redacts sensitive diagnostics.
- TypeScript adds the `cosens-sdk/web` entry point for browsers and edge runtimes such as Cloudflare Workers. It uses only `fetch` and provides Memory, Virtual User management and a cloud `CloudClient` that takes material content instead of file paths. Node `uploadFile` and `documentUpload` also accept a `Blob` as `file`.
- TypeScript accepts the OAuth access token of a signed-in CoSens user in place of an API key: `accessToken` on Memory calls and on the cloud `CloudClient`. Tokens are never read from the environment.
- TypeScript adds Virtual User management with an access token: `createVirtualUser`, `listVirtualUsers` and `getVirtualUser`.
- Python and TypeScript errors from Memory, Virtual User management and cloud RSI carry a code for failures without an HTTP answer: `timeout` when the time limit ran out, `network_error` (`service_unavailable` for RSI) otherwise. A 2xx reply that is not the expected JSON has code `invalid_response`, including a Recipe list that is not a list (previously a bare TypeError in TypeScript, an empty list or AttributeError in Python).
- TypeScript gives a file service reply without a `file_id` the code `invalid_response`.
- Python and TypeScript accept a plain HTTP base URL only for a service on this machine (`localhost`, `127.0.0.1`, `[::1]`); every other address must be HTTPS.
- Python and TypeScript return a redacted `invalid_tool_arguments` result when a batch of automatic Memory lookups or recall feedback calls fails schema validation. Valid siblings receive `batch_not_executed`. The SDK skips dispatch, keeps the existing turn limit and never replays completed calls. Mixed batches still raise before any dispatch.

## Python 0.11.13

- Python accepts the OAuth access token of a signed-in CoSens user in place of an API key: `access_token` on Memory calls, `CloudRSIClient` and cloud `RSIClient`. Tokens are never read from the environment.
- Python adds Virtual User management with an access token: `create_virtual_user`, `list_virtual_users` and `get_virtual_user` in the CoSens account service.

## Python 0.11.12

- Python now installs from PyPI as `cosens`. The import path remains `cosens`. When upgrading, uninstall `cosens-sdk` first because the two distributions share files.
- Python hardens cloud credential handling and reports the installed SDK version in its User-Agent.

## Python 0.12.0 and TypeScript 0.11.0

- Python and TypeScript keep tool calls and results without replaying hidden answer drafts during automatic non-streaming Chat Completions tool loops. With a populated catalogue, remind the Agent to read matching Recipes and verify field values before delivery.

- Python RSI preserves adjacent analysis fields when a model embeds a tool parameter marker between two complete JSON values. The full analysis schema still applies. Excessive JSON nesting requests a corrected response.

- Return a recipe_not_found tool result to the Agent for missing Recipe IDs. Direct API errors and permission handling are unchanged.

- Increase the shared profile, Memory and Recipe retrieval budget from 200 ms to 600 ms. Requests continue as soon as retrieval finishes.

- Agent recall feedback reports an unconfirmed result on Memory service errors so the model can continue the task. Direct feedback API calls still raise errors. Clarify the distinction between saving preferences and learning a Recipe, and preserve the requested format when using a Recipe.
- **Breaking** Python and TypeScript OpenAI wrappers now let the Agent submit reusable work to RSI without asking first. Remove `before_learn` / `beforeLearn` and any approval argument to `handle_tool_call`. For applications requiring manual review, disable the learning tools with `learning=False` or `learning: false` before upgrading. In Python pass `resolve_document` and `file_base_url` by keyword.
- Add Memory detail and feedback operations, one-call document ingestion and native streaming tool handling. Agent Memory detail operations require a compatible Gateway deployment.
- Learning tool descriptions instruct the Agent to report the returned execution status accurately, distinguish queue acceptance, running, completion and publication, avoid promising proactive notifications or automatic tracking, and query status when needed for the current task or when asked. Later use remains the Agent's decision. These instructions do not guarantee model behavior.

- Identify Memory requests with the same versioned User-Agent as RSI. Document runtime checks, package names, key setup and regional cloud paths.
- **Breaking** Python and TypeScript trim surrounding spaces, tabs and line endings from CoSens keys. Embedded whitespace, non-ASCII characters and explicit empty keys are rejected. Python cloud RSI no longer falls back to the environment for empty strings. Omit the option to use the environment. Cloud errors redact keys. See SECURITY.md for error-reporting configuration.

## Python 0.11.6 and TypeScript 0.10.8

### Breaking

- Local RSI now accepts up to 20 MiB per `input` or `artifact` file. Remove `config.max_input_file_bytes` from client options. Existing tasks ignore the retired setting. The 32 MiB batch budget and cloud limits are unchanged.

## TypeScript 0.10.7

- Publish the TypeScript SDK as `cosens`. Update imports to `cosens/rsi` and `cosens/memory`.

## Python 0.11.5 and TypeScript 0.10.6

- On macOS the local Recipe installer checks the full UTF-8 paths in both staging and the final version directory. Paths that exceed the device limit now report how to shorten them before a version is installed. The ZIP path limit stays at 1,024 bytes on all platforms.

## Python 0.11.4 and TypeScript 0.10.5

- Local RSI clients accept `config.max_input_file_bytes` for input and artifact files. The default is 4 MiB and the maximum is 20 MiB. The 32 MiB attachment budget and test output limits stay unchanged.
- `preflight_materials` reports attachment counts, byte totals and size issues without creating work. Snapshot creation verifies and copies files in chunks. Cloud errors retain material diagnostics when supplied by the service.

## Python 0.11.3

- `execution_append_evidence()` and `task_restart()` take `evidence.context_path` only when the context changed. Omit it to append files alone. A context byte-identical to the Execution's latest stored context is not stored again, so an append of the same context with no files changes nothing. Cloud appends send no `context` when `context_path` is omitted.
- Local analysis and feedback extraction read only the latest context of an Execution; an earlier context that a later one replaced is left out of the evidence catalog.

## TypeScript 0.10.4

- `execution_append_evidence()` and `task_restart()` take `evidence.context_path` only when the context changed, as in Python. A context byte-identical to the Execution's latest stored context is not stored again, and cloud appends send no `context` when `context_path` is omitted.
- Local analysis and feedback extraction read only the latest context. Friday replay still takes the original request from the first context.

## Python 0.11.2

- RSI clients support `region="US-dev"` for the CoSens US Dev gateway.
- Local RSI streams Chat Completions model responses so long generations can keep proxy connections active.

### Breaking

- The RSI address resolves only one way: an address that ends in `/api/rsi` is used as is, and any other address gets `/api/rsi` appended. Addresses ending in `/api`, `/api/v1` or `/v1` are no longer kept as the RSI mount, because the RSI service no longer serves `/v1`. Set `COSENS_RSI_BASE_URL` or `config.rsi_base_url` to the gateway address or to its `/api/rsi` mount.
- A pending or completed local Recipe upload matches only the exact RSI address and Virtual User it was recorded with. Records saved under the former CN `/api/v1` mount no longer match `/api/rsi`. Before upgrading, use Python SDK 0.11.1 with the same CN gateway's `/api/rsi` mount and the same Virtual User to finish pending uploads.

## TypeScript 0.10.3

- RSI clients support `region: 'US-dev'` for the CoSens US Dev gateway.

### Breaking

- The RSI address resolves only one way, as in Python: an address that ends in `/api/rsi` is used as is, and any other address gets `/api/rsi` appended. Addresses ending in `/api`, `/api/v1` or `/v1` are no longer rewritten to `/api/rsi`, because the RSI service no longer serves `/v1`. Set `COSENS_RSI_BASE_URL` or `config.rsi_base_url` to the gateway address or to its `/api/rsi` mount.
- A pending or completed local Recipe upload matches only the exact RSI address and Virtual User it was recorded with. Records saved under `/v1`, `/api/v1`, `/api` or the bare gateway no longer match `/api/rsi`. Before upgrading, use the previous SDK with the same gateway's `/api/rsi` mount and the same Virtual User to finish pending uploads. Completed receipts remain readable offline with no gateway configured.
- `CloudClient.request()` no longer strips a leading `/v1` from the route; pass routes relative to the mount (a leading `/api/rsi` is still accepted).

## Python 0.11.1

- Local `execution_create()` installs older published Recipes byte for byte: a single Markdown file, a ZIP without `manifest.json` (also when everything sits in one directory), and a ZIP whose manifest describes each file by size and SHA-256. When a Markdown file or a ZIP without `manifest.json` has no `name` and `description` header in `RECIPE.md`, the installed copy gets one from the Recipe version's name and description, as cloud RSI does; the published original is not changed. A ZIP with a `manifest.json` still needs its own header, and uploads still require the current package format.
- New Memory functions for document upload in two steps: `upload_file()` stores a local file (or, with `unpack=True`, the files of a zip) in the CoSens file service and returns file IDs; `document_upload()` ingests those `file_ids` with `mode`, `distill`, `source`, `scope`, `wait_seconds`, `thread_id`, `summary`, `background` and `created_at`; `get_document_batch()` reads a batch's status. `MemoryError.details` carries the service's structured error data, including the reason for each rejected file.
- Python uses `/api/rsi` for every built-in RSI region. Pending uploads saved under the previous CN path can resume on the same gateway and Virtual User.

## TypeScript 0.10.2

- The TypeScript Recipe package reader reads ZIP64 archives within the same size and entry limits, as Python does, so local `execution_create()` also installs older published Recipes that a tool wrote as ZIP64.
- Local `execution_create()` installs older published Recipes byte for byte: a single Markdown file, a ZIP without `manifest.json` (also when everything sits in one directory), and a ZIP whose manifest describes each file by size and SHA-256. When a Markdown file or a ZIP without `manifest.json` has no `name` and `description` header in `RECIPE.md`, the installed copy gets one from the Recipe version's name and description, as cloud RSI does; the published original is not changed. A ZIP with a `manifest.json` still needs its own header, and uploads still require the current package format.
- New Memory functions for document upload in two steps: `uploadFile()` stores a local file (or, with `unpack: true`, the files of a zip) in the CoSens file service and returns file IDs; `documentUpload()` ingests those `fileIds` with `mode`, `distill`, `source`, `scope`, `waitSeconds`, `threadId`, `summary`, `background` and `createdAt`; `getDocumentBatch()` reads a batch's status. `MemoryError.details` carries the service's structured error data, including the reason for each rejected file.
- Local TypeScript RSI clients accept `region` (`CN`, `CN-dev`, or `US`) for cloud Recipe uploads and downloads. Gateway selection uses `config.rsi_base_url`, then `region`, then `COSENS_RSI_BASE_URL`.
- TypeScript local execution inputs reject the cloud-only `created_at` evidence field.
- TypeScript cloud execution creation and evidence append accept an optional original evidence time in `created_at` and reject ambiguous dates or times without a timezone.
- The TypeScript SDK preserves the Rubrics associated with a published Task version and sends its criteria with the ZIP. The service assigns the next version number when uploading to an existing Recipe.
- TypeScript `execution_create()` accepts `evidence.input_text` as a replay input for tasks whose request comes from chat.
- Local TypeScript RSI activates newly generated Recipes after one replay regardless of score. Versions with pending clarification are provisional. The SDK freezes the final Task ZIP after clarification, and explicit retests use the Rubric to decide whether to publish.
- Local RSI explains test results in plain language and uses the primary language of the current task for test reasons, clarification questions, and their options.
- Local TypeScript RSI uses the Responses API for GPT-6.2 Sol and Astra tool calls. Model HTTP errors expose bounded upstream diagnostic fields in `error.upstream_error` when available.
- TypeScript cloud RSI requests, including local Recipe sync, use the gateway mount `/api/rsi`. Previously saved Recipe destinations still match the same gateway and Virtual User after the path change.
- A local Task can publish its approved ZIP as a new version of a cloud Recipe that is already cached on the device.
- Local `execution_create()` can download a missing published Recipe before queuing an update and keep its formal cloud identity. Local Recipe references can pin a version with `recipe_version_id`.
- Local RSI in TypeScript adds `task_list()`, `task_get()`, and `task_restart()` for task cards, clarification history, and execution restarts. Task details expose a ZIP for the final qualified Recipe version.
- Local SQLite schema v10 stores one row per Task in `recipes`, including its root Execution ID, Recipe and version IDs, and ZIP path. The migration preserves existing execution history, Recipe files and upload receipts.
- Local `task_get()` returns the current `recipe_id`, final `recipe_version_id`, and `recipe_zip_path` at the top level. The version and path are null until the final artifact is ready.

### Breaking

- Cloud RSI constructors use `region` (`CN`, `US`, or `CN-dev`) for gateway selection. Omit `region` to use `COSENS_RSI_BASE_URL`. Configure the original gateway when resuming a pending local upload.
- TypeScript `rubrics_get()` now takes a Recipe ID and an exact Recipe version ID. The SDK removes `rubrics_list()`.
- TypeScript `recipe_download()` now returns a signed URL string from `POST /download-url`. Use that URL to download the ZIP.
- Local Recipe replay runs Python and TypeScript scripts with the Worker account's host permissions. Remove `test_python_image` and `test_script_mode` from new local client configurations. The Worker reads previously saved configurations and disregards the retired settings.
- `recipe_list()` no longer returns `status`. Use `task_list()` or `task_get()` for local task status and `active_version_id` to find the available Recipe version.
- The TypeScript SDK removes `recipe_insert()`. Local `recipes_upsert()` takes a `task_id` and finds the task's final ZIP. An optional `recipe_id` publishes a new version of that cloud Recipe. The upload uses `config.headers` for authentication. Both modes accept `idempotency_key`; cloud clients pass a ZIP path.
- Local `RSIClient` now requires `model_id`, `api_key`, and `base_url` as constructor arguments when configured to run an Execution. Move the model ID and URL out of `config` and supply the model key as `api_key`. The SDK sends the key as a Bearer token to the OpenAI-compatible model endpoint. `config.headers` carries CoSens authentication for local Recipe downloads and uploads.

## Python 0.11.0

- Python Recipe generation retries identify the first field that copied learning evidence and ask the model to check the whole draft for copied examples while preserving fixed requirements.
- Local Python RSI clients accept `region` (`CN`, `CN-dev`, or `US`) for cloud Recipe uploads and downloads. Gateway selection uses `config.rsi_base_url`, then `region`, then `COSENS_RSI_BASE_URL`.
- Python service workers can request metadata for the `read_evidence` text ranges the feedback model received. Each receipt binds the page hashes to the accepted feedback result.
- Python emits feedback receipts only after the feedback operation completes successfully.
- Python cloud execution creation and evidence append accept an optional original evidence time in `created_at` and reject ambiguous dates or times without a timezone.
- Python: a service engine declares `runs_replay_scripts = False`, and its Recipe replay then offers no `run_python` or `run_typescript` tool and runs no model-written code; checks that need execution stay unverified. Local replay is unchanged. A service that replays Recipes on a shared host must declare this in the same change that moves it to this version.
- The Python SDK preserves the Rubrics associated with a published Task version and sends its criteria with the ZIP. The service assigns the next version number when uploading to an existing Recipe.
- Python `execution_create()` accepts `evidence.input_text` as a replay input for tasks whose request comes from chat.
- Local Python RSI activates newly generated Recipes after one replay regardless of score. Versions with pending clarification are provisional. The SDK freezes the final Task ZIP after clarification, and explicit retests use the Rubric to decide whether to publish.
- Local RSI explains test results in plain language and uses the primary language of the current task for test reasons, clarification questions, and their options.
- Python cloud RSI requests, including local Recipe sync, use `/api/v1` in CN and `/api/rsi` in US and CN-dev. Explicit `/api`, `/api/v1`, `/api/rsi`, and `/v1` mounts are preserved. Previously saved CN Recipe destinations match the former CN mount for the same Virtual User; custom mounts remain distinct.
- A local Task can publish its approved ZIP as a new version of a cloud Recipe that is already cached on the device.
- Local `execution_create()` can download a missing published Recipe before queuing an update and keep its formal cloud identity. Local Recipe references can pin a version with `recipe_version_id`.
- Local RSI in Python adds `task_list()`, `task_get()`, and `task_restart()` for task cards, clarification history, and execution restarts. Task details expose a ZIP for the final qualified Recipe version.
- Local SQLite schema v10 stores one row per Task in `recipes`, including its root Execution ID, Recipe and version IDs, and ZIP path. The migration preserves existing execution history, Recipe files and upload receipts.
- Local `task_get()` returns the current `recipe_id`, final `recipe_version_id`, and `recipe_zip_path` at the top level. The version and path are null until the final artifact is ready.

### Breaking

- Cloud `RSIClient` no longer accepts `base_url=` or supplies a default gateway. If you previously set only `COSENS_API_KEY`, also pass `region=` (`CN`, `US`, or `CN-dev`) or set `COSENS_RSI_BASE_URL`. For a custom gateway, remove `base_url=` and set `COSENS_RSI_BASE_URL` to its URL. Use the original gateway when resuming a pending local upload.
- Python `rubrics_get()` now takes a Recipe ID and an exact Recipe version ID. The SDK removes `rubrics_list()`.
- Python `recipe_download()` now returns a signed URL string from `POST /download-url`. Use that URL to download the ZIP.
- Local Recipe replay runs Python and TypeScript scripts with the Worker account's host permissions. Remove `test_python_image` and `test_script_mode` from new local client configurations. The Worker reads previously saved configurations and disregards the retired settings.
- `recipe_list()` no longer returns `status`. Use `task_list()` or `task_get()` for local task status and `active_version_id` to find the available Recipe version.
- The Python SDK removes `recipe_insert()`. Local `recipes_upsert()` takes a `task_id` and finds the task's final ZIP. An optional `recipe_id` publishes a new version of that cloud Recipe. The upload uses `config.headers` for authentication. Both modes accept `idempotency_key`; cloud clients pass a ZIP path. In the return value, replace `id` with `recipe_id` and `active_version_id` with `recipe_version_id`.
- Local `RSIClient` now requires `model_id`, `api_key`, and `base_url` as constructor arguments when configured to run an Execution. Move the model ID and URL out of `config` and supply the model key as `api_key`. The SDK sends the key as a Bearer token to the OpenAI-compatible model endpoint. Remove the old model authentication headers from `config.headers`, including any model `Authorization` header. Keep only headers intended for CoSens Recipe downloads and uploads in `config.headers`.

## TypeScript 0.10.1

- `getMemory` and `getMemoryExperience` accept `baseUrl` and `apiKey`, like the other Memory functions and like Python 0.10.1. Both must be supplied together; the call then goes to that HTTPS Memory deployment with that key and sends `X-CoSens-Auth-Type: api_key`. Virtual User selection is still rejected for these two calls.

## Python 0.10.1

- `get_memory` and `get_memory_experience` accept `base_url` and `api_key`, like the other Memory functions. Both must be supplied together; the call then goes to that Memory deployment with that key. Virtual User selection is still rejected for these two calls.

## TypeScript 0.10.0

The first npm release of the RSI SDK: `npm install cosens-sdk`. It has the same atoms and results as Python 0.10.0, including the breaking changes listed under Python 0.10.0 below: cloud `RSIClient` by default and the local Worker with `data_dir` and `config`; Executions, Rubrics, Recipes (with `recipe_insert`) and clarification answers; and the six Memory functions. The npm versions 0.1.0 to 0.5.3 of `cosens-sdk` were an earlier SDK; they were unpublished on 2026-11-14 and those version numbers cannot be reused.

- Cloud `RSIError` carries the HTTP `status` of a service error, as Python's errors do.
- Cloud `RSIClient({ mode: 'cloud', timeout })` sets the request timeout in seconds (default 60), as Python's `timeout=` does.
- Package: Apache-2.0 `license` metadata; an ES module that CommonJS loads with `require()` (Node.js 22.12 or later, now the minimum); entry points `cosens-sdk`, `cosens-sdk/rsi`, `cosens-sdk/memory`; published from CI with npm provenance.

## Python 0.10.0 and TypeScript 0.10.0

### Breaking

- Python and TypeScript: Memory calls use `https://rsi.cosens.ai/api/memory` (no `/v1`). The service no longer answers `/api/v1/memory`, so earlier releases' Memory calls stop working once it is live; upgrade, or pass the new URL as `base_url` / `baseUrl`.
- TypeScript: the `virtual_user_id` alias for `virtualUserId` in cloud `RSIClient` options and Memory calls is removed, with no fallback. Passing `virtual_user_id` is rejected at compile time (a type error) and at runtime (a `TypeError` before any request is sent), in every cloud `RSIClient` and Memory entry point. `virtualUserId` (TypeScript) and `virtual_user_id=` (Python) remain the client options that set the `X-Virtual-User-Id` request header, the only way the service identifies a Virtual User.

- TypeScript: the Recipe result naming rule below also applies to the TypeScript local and cloud clients.

## Python 0.10.0

### Breaking

- Recipe results use one naming rule: an object's own ID is `id`, and a reference to another object is `<object>_id`. `recipe_insert(path)` now returns the same Recipe object as `recipe_get` (read `id` and `active_version_id`) instead of `{recipe_id, recipe_version_id}`. `recipe_list()` rows rename `available_version_id` to `active_version_id`, matching `recipe_get`; rows keep `recipe_id` because a first-learning row has no Recipe yet. `recipe_get(recipe_id)` now defaults `version` to `"active"`. Python and TypeScript, local and cloud.

## Python 0.9.2

- Cloud `recipe_insert(path)` uploads your own Recipe: the SDK validates the Skill Markdown file locally (YAML frontmatter with nonempty `name` and `description`) and sends it to `POST /recipes`, which publishes it as version 1. Local mode is unchanged.

## Python 0.9.1

- Supported Memory calls can specify an HTTPS service URL and explicit API key per call.
- Python and TypeScript cloud RSI clients support explicit Virtual User selection. Supported Memory calls accept a per-call selection; unsupported Memory overview and experience calls reject it.
- Local clarification continuations can start automatically with refreshed headers from the same credential scope and model endpoint.
- Local `recover` accepts a Recipe ID and `retry_key` to resume a timed-out execution with its existing checkpoints and idempotent dispatch.
- Local Recipe tests can run Python in an isolated Docker workspace when a trusted local image is configured. Publication requires actual execution evidence when the task calls for Python.

## Python 0.9.0

- `RSIClient()` with no arguments is **cloud mode**: the CoSens service learns with CoSens models, authenticated by `COSENS_API_KEY` (or `api_key=`, `base_url=`). Only the files named in `evidence` are uploaded. Methods and results are the same as local mode; `recover()` returns `{"started": 0}`.
- `RSIClient(data_dir=..., config=...)` (or `mode="local"`) keeps the local Worker unchanged.
- TypeScript: `new RSIClient()` is cloud mode, `new RSIClient({ data_dir, config })` local. All `RSIClient` methods are now async in both modes.

## Python 0.8.3

- A final structured result whose fields arrive as the text `"None"` or `"null"` is read as null, and objects sent as JSON strings are decoded leniently, so models that stringify nested results (seen with qwen3.8-27b) no longer fail analysis after three attempts.
- The retry message lists what is still wrong after that decoding, not the original type errors.

## Python 0.8.2

- `config` accepts optional `max_tokens` and `timeout` (seconds). `max_tokens` is no longer fixed at 4096: when unset, requests leave the completion budget to the model endpoint, so reasoning models are not cut off.
- Model requests name the SDK in the User-Agent (`cosens-sdk-python/<version>`, TypeScript `cosens-sdk-typescript/<version>`), which endpoints behind bot filters accept.
- When the model's final structured result does not validate, the retry message names the fields to fix, and objects or arrays sent as JSON strings are decoded before validation.

## Python 0.8.1

### Breaking

- `execution_create(evidence=..., idempotency_key=...)` no longer takes `base_recipe_id`. To revise a Recipe, add one evidence file with `role: "recipe"`; with `recipe_id` the new version joins that Recipe (which must exist and have an available version), without it a new Recipe is created. The returned execution carries `recipe_id` from the moment it is queued.
- `execution_list(query=None)` replaces paging: it returns the unarchived executions, or with `query={"execution_ids": [...]}` the matching ones (archived included), oldest first.
- `recipe_list(query=None)` accepts `query={"recipe_ids": [...]}`. Each item has `execution_ids` (most active first) in place of `execution_id`.
- `recipe_get` returns `id`, `name`, `created_at`, `updated_at`, `archived_at`, the three version IDs and `selected_version`; `revision` and `description` are gone.
- The local SQLite store upgrades to schema v5 in one transaction on start. Stop Workers of older versions that use the same data directory first.

## Python 0.8.0

### Breaking

The Python package is now the local RSI SDK, `cosens.rsi`. Learning runs on the developer's machine with the developer's own tool-calling model; the package no longer calls the CoSens service.

- New: `from cosens.rsi import RSIClient`, with `RSIClient(data_dir=..., config={"model", "base_url", "auto_start"})` and the atomic functions `execution_create`, `execution_get`, `execution_list`, `execution_append_evidence`, `execution_cancel`, `execution_clarification_answer`, `rubrics_list`, `rubrics_get`, `recipe_list`, `recipe_get`, `recipe_test`, `recipe_version_set_archived` and `recover`. See `docs/local-rsi.md`.
- A Worker queued in local SQLite extracts user feedback, analyzes the evidence, writes Rubrics and a Recipe, replays the task with the Recipe, scores the result independently and publishes the version that passes. The model key is read from `RSI_MODEL_API_KEY`.
- Removed with no aliases: the `cosens(...)` OpenAI wrapper, `CoSensClient`, the service atoms (tasks, executions, feedback, learning, Recipes, documents, Memory), the OpenAI Agents and Responses adapters, and `cosens.local.LocalRSI`. Applications that need them stay on 0.7.0.
- The hosted execution-API changes that were listed as unreleased after 0.7.0 were never published and are not part of this release.
- New dependencies: `langgraph` and `langgraph-checkpoint-sqlite`. The `agents` extra is gone.

## Python 0.7.0

### Breaking

- `cosens.local` uploads each new current Recipe version to the service's Recipe store (`/v1/recipes`) instead of publishing it to Memory. The upload carries no evidence references and names the last version the store is known to have, so a version uploaded first from another machine makes it a `publish_conflict`; the local version stands either way. `publish_recipe(recipe_id)` retries the upload.
- `LocalRSI.recall_recipes` is removed. Use `search_recipes(query, limit=10)`, `list_recipes(limit=20, cursor=None, origin=None)` and `get_recipe(recipe_id, version=None)`. `create_task(..., recipe=...)` takes a Recipe returned by `get_recipe`: an uploaded Recipe continues under its own `recipe_id` and version, and a Recipe generated by the service starts a new local chain without its evidence references.
- `LocalRSI(memory=...)` is renamed `LocalRSI(client=...)`, because the client now serves Memory recall and the Recipe store. `memory=` still works and emits a `DeprecationWarning`.
- Recipes that 0.6 published to Memory are not read. A 0.6 local database is upgraded in place when opened, and its Recipe versions become `pending` uploads, because none of them is in the Recipe store yet.

### Added

- `upload_recipe`, `get_recipe`, `list_recipes` and `search_recipes` on `client.atoms` and `client.sync_atoms`.
- `RSIHTTPError.current_version` carries the chain's current version from a Recipe version conflict.
- `contract/local-rsi/recipe-upload.schema.json` pins the uploaded Recipe's schema.

### Changed

- `cosens.local` writes Recipes that carry more of what a task teaches. Generation keeps every convention that carries across tasks: value tables, thresholds, formulas, allowed values, status rules, required output fields, and name formats as placeholder patterns. Where a reference gives numeric results beside the labels that produced them, it fits and checks the simplest rule that reproduces every row. Each case-to-action mapping lists the field values that set the case apart, and says what the references do when no mapping matches. See [the research notes](python/docs/research/local-recipe-generation.md).
- A new Recipe version keeps the steps and lessons of the previous one for other kinds of task, with their evidence references, and may cite evidence the previous version already cited.
- A Recipe may hold up to 30 steps, 20 lessons and 32,000 characters of text (was 8 steps, 5 lessons and 6,000 characters). Step instructions may be 1,200 characters, `when` and `when_not` 1,500.
- Memory recall for a Recipe uses a token budget of 8,000 (was 2,000), enough for several reference sources of 2-3k tokens each.

## Python 0.6.1

### Fixed

- `import cosens.local` without the `local` extra raises an `ImportError` that names `pip install 'cosens-sdk[local]'` instead of a bare `ModuleNotFoundError: jsonschema`.

## Python 0.6.0

### Added

- `cosens.local.LocalRSI` runs the Task, Revision and Recipe workflow in your own process with your own model, through `ChatCompletionsModel` (your `AsyncOpenAI` client) or `CodexCLIModel` (your Codex login). CoSens is used only as Memory: the current Recipe version is published there and `recall_recipes` finds it from another machine. Install `cosens-sdk[local]`. TypeScript does not have this yet.
- `RSITransportError` is importable from `cosens`, like the other error classes (it was only in `cosens.errors`).

## Python 0.5.0 / TypeScript 0.6.0

### Breaking

- `include_memory` / `includeMemory` on `start_execution` / `startExecution` (and on `start` / `startWorkflow`) is renamed `recall_memory` / `recallMemory`. It asks the RSI service to recall Memory by the task objective and freeze it into the execution request; a Recipe generated from that execution recalls Memory only when it was set. The service rejects the old name.
- `record_feedback` / `recordFeedback` require `source`, one of `human`, `evaluator`, `reference`, `automated_check` or `downstream`, so Recipe attribution can weigh feedback by where it comes from. The runner and proxy `feedback(...)` helpers take it too; the OpenAI proxy records a user's follow-up message as `human`.
- The provider-specific model client factory and its base URL constant were removed from both SDKs. Build a standard OpenAI client for your model gateway and pass it to `cosens(...)`.
- The `auto` decision defaults changed: 5-second timeout (was 60), a 1024-token output budget including reasoning (was uncapped in Python, 256 in TypeScript), and no retries.
- The decision model now writes only `activate` and `reason` (plus `feedback` for a linked turn). The task objective is the user's text and `task_family` is `"general"`. Successful decisions on `deepseek-flash` used at most 139 output tokens (294 with feedback) instead of up to 826.
- A Recipe-match call that times out, is cut off or returns an invalid result no longer discards the capture: the turn is recorded without a Recipe and carries `recipe_match_error`.
- The wait helpers (`wait_workflow_job`, `wait_learning`, `waitWorkflowJob`) raise `RSICandidateFailed` / `RSICandidateFailedError` when a Recipe candidate failed, instead of returning it.
- Injected Recipe/Memory context is plain text bounded by `max_context_chars` / `maxContextChars` (default 4000), not the raw JSON bundle. Evidence references and Memory scores are no longer sent to the model. Nothing is injected when there is no matched Recipe and no Memory.

### Added

- `decision_client` / `decisionClient` and `decision_extra_body` / `decisionExtraBody` for the decision and Recipe-match calls, e.g. a separate non-reasoning model, or a reasoning switch your gateway accepts.
- `max_context_chars` / `maxContextChars` on `cosens(...)` and the task workflow runners.
- `RSICandidateFailed` (Python) / `RSICandidateFailedError` (TypeScript) with `code`, `phase`, `retryable`, `upstream_status`, `upstream_code`, `candidate_id` and `request_id`, read from the service's `error_detail`.
- Successful responses expose `x-request-id` as `.request_id` (Python) / non-enumerable `requestId` (TypeScript).
- `key` is optional on `start_recipe_candidate` / `startRecipeCandidate`; the default is derived from the task, revision and completion budget, identically in both SDKs.

### Fixed

- A request without user text makes no decision call and is recorded as `capture: "no_user_text"`.

- Python: a failed or timed-out decision now records a turn (`last_turn_id` is set) with `capture: "decision_failed"` and `decision.error_type` / `decision.error`, as TypeScript already did. Output cut off at the token limit (`finish_reason=length`) is reported as such. `get_auto()` includes `capture`, `decision_reason` and `decision_error_type`.
- Python: `client.cosens.get_turn(None)` returns `None` instead of raising `TypeError`.

- TypeScript: a declined (`activate: false` or `mode: 'disable'`) turn no longer lists Recipes, runs the Recipe-match model call or injects context (Python fixed this in 1baf0ef).
- An empty Recipe list is cached for 60 seconds and skips the Recipe-match call; candidate details are fetched concurrently; the matcher receives only title, when and when_not.

### Packaging

- Both packages are licensed under Apache-2.0. `LICENSE` and `NOTICE` ship in the wheel, sdist and npm package, and the package metadata carries the SPDX identifier.
