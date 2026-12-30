# CoSens Python RSI SDK

Install with `python -m pip install --upgrade cosens`. If you previously installed `cosens-sdk`, first run `python -m pip uninstall cosens-sdk`. Both packages use the same `cosens` import path.

Cloud mode uses `COSENS_API_KEY` by default. Pass `region="CN"` for `https://friday-rsi-cn.stardust-ai.com/api/rsi`, `region="US"` for `https://rsi.cosens.ai/api/rsi`, `region="CN-dev"` for `https://friday-memeory-dev.rosettalab.top/api/rsi`, or `region="US-dev"` for `https://rsi-dev.cosens.ai/api/rsi`. When you omit `region`, set `COSENS_RSI_BASE_URL` to the gateway address or to its RSI mount. An address that ends in `/api/rsi` is used as is; the SDK appends `/api/rsi` to any other address, including one that ends in `/api`, `/api/v1`, or `/v1`. Routes such as `/executions` are relative to the mount.

```python
from cosens.rsi import RSIClient

rsi = RSIClient(region="CN")
run = rsi.execution_create(
    evidence={
        "context_path": "context.txt",
        "input_text": "Summarize sales.csv by month and save report.md.",
        "files": [{"path": "sales.csv", "role": "input"}],
    },
    idempotency_key="delivery-42",
)
print(rsi.execution_get(run["id"])["status"])
```

`execution_append_evidence` takes `context_path` only when the context changed: omit it to append files alone, and a context identical to the Execution's latest one is not stored again. Analysis reads the latest context. For cloud RSI, `execution_create` and `execution_append_evidence` accept an optional offset-aware ISO 8601 timestamp in `evidence["created_at"]`. Supply the original creation time when known. Omitting it leaves the original time unknown.

In both modes, `execution_create()` accepts optional `evidence["input_text"]` and preserves it as a UTF-8 file named `task-input.txt` with role `input` for replay. The cloud SDK uploads the files listed in `evidence` and the optional `recipe_reference`.

To run local RSI, pass a data directory and the model's `model_id`, `api_key`, and `base_url`.

```python
import os

rsi = RSIClient(
    data_dir="./.rsi-python",
    model_id="your-model",
    api_key=os.environ["RSI_MODEL_API_KEY"],
    base_url="http://127.0.0.1:8000/v1",
)
```

Every learning run uses the account's Memory. Cloud Workers use the caller's permissions. Local Workers need `COSENS_API_KEY` and use the Memory endpoint for the selected `region` (US by default). The model key remains separate. Wait for older jobs to finish before upgrading. Explicit `recipe_test` runs do not use Memory.

Use `await memory_experience_search(query="...")` to find ordinary experiences and learned patterns together. Patterns carry version and validation metadata in `pattern`. See [experience learning](docs/local-rsi.md#经验学习) for replay and publication rules.

The model must support OpenAI-compatible Chat Completions and tool calls. For cloud Recipe operations from a local client, pass `region="CN"`, `region="CN-dev"`, `region="US"`, or `region="US-dev"` to `RSIClient`. The SDK selects the gateway from `config.rsi_base_url`, then `region`, then `COSENS_RSI_BASE_URL`. Use `config.headers` to authorize those operations. Local `execution_create()` can download a missing published Recipe before queuing an update, and `recipe_reference.recipe_version_id` can pin the baseline. After rotating the model key, create a Client with the same data directory and `config.credential_scope` and the new `api_key`. `rsi.recover()` resumes that account's unfinished work with the new Client settings, and `rsi.recover(recipe_id=recipe_id)` limits recovery to one SDK Recipe. Local Recipe reads include a `storage_path` relative to `data_dir`. See the [atomic API and Hook lifecycle](docs/local-rsi.md) and the [Python Hook example](examples/05_rsi_sdk_v2.py).

### Virtual User selection

For cloud RSI, use `RSIClient(virtual_user_id="vu_...")` to bind this client to a Virtual User. The option sets the `X-Virtual-User-Id` request header, which is how the service identifies the Virtual User. Use separate clients for separate Virtual Users. Local RSI does not accept this option. Memory's `memory_recall`, `memory_ingest`, `memory_experience_search`, `memory_experience_upsert`, `get_memory_items`, and `get_memory_job` take an optional `virtual_user_id` per call. `get_memory` and `get_memory_experience` do not support Virtual User selection: passing `virtual_user_id` raises `MemoryError` with `status=400` and `code="VIRTUAL_USER_UNSUPPORTED_ROUTE"` before any request is sent. Calls without a selection use the authenticated account. The server checks each caller's current grant; availability depends on the service deployment.

For a different Memory deployment, pass both `base_url` (the HTTPS Memory API URL, including its deployment-specific path) and `api_key` to any Memory function: `memory_recall`, `memory_ingest`, `memory_experience_search`, `memory_experience_upsert`, `get_memory_items`, `get_memory_job`, `get_memory_experience`, or `get_memory`. For example, `await memory_recall(query="...", base_url="https://memory.example/memory", api_key="...")`. The explicit key is used only for that call; the configured URL cannot contain credentials, a query, a fragment, or path traversal, and redirects are not followed.

To add a document to Memory, store the file first and then submit its ID: `stored = await upload_file(path="report.pdf")`, then `await document_upload(file_ids=[stored["file_id"]])`; `get_document_batch(batch_id)` reads the outcome. Pass `unpack=True` to upload a zip as separate files. Both functions take `virtual_user_id`. `base_url` on `upload_file` is the file service address (default `https://api.cosens.ai`), not the Memory API URL. Acceptance is not completion: check `recall_ready` on each entry of `files`. Through the default gateway keep `wait_seconds` at 45 or less, because the gateway ends a request after 60 seconds and the response with its `batch_id` is lost. When every file is rejected, `MemoryError.details["rejected"]` gives each file's reason. See the [parameter table](docs/local-rsi.md).

Use `rsi.task_list()` for local task cards and `rsi.task_get(task_id)` for clarification history and the final ZIP. To start a fresh Execution in the same task, call `rsi.task_restart(task_id, idempotency_key=request_id)`. Reuse the key when resending the same restart request.

`rsi.task_get(task_id)` returns `recipe_version_id` and `recipe_zip_path` once the final ZIP is ready. Publish the task with `rsi.recipes_upsert(task_id=task_id)`. Pass `recipe_id=existing_id` to target an existing cloud Recipe. Use the original gateway URL when retrying a pending upload. A cloud client takes a ZIP path with `rsi.recipes_upsert(path)`.

### OAuth access tokens

An app that signs its users in with CoSens OAuth can call the APIs with each user's access token instead of an API key. Every Memory function (including `upload_file` and `document_upload`) takes `access_token=...`, and so does the cloud client: `RSIClient(access_token=..., region="US")`. A token is never read from the environment, `base_url` is optional with it, and passing both `api_key` and `access_token` raises `ValueError`. With `document_upload(path=...)`, a custom Memory `base_url` still needs `file_base_url`. The token is redacted from error messages like an API key.

### Virtual User management

The account service (default `https://api.cosens.ai`) creates and reads Virtual Users. It accepts only OAuth access tokens, not API keys:

```python
from cosens import create_virtual_user, get_virtual_user, list_virtual_users

vu = await create_virtual_user(name="Visitor 42", access_token=token)
await list_virtual_users(access_token=token)
await get_virtual_user(vu["vuId"], access_token=token)
```

Each call returns the service's Virtual User records unchanged (`vuId`, `name`, `ownerAccountId`, `role`, `createdAt`, `updatedAt`); pass `vuId` as `virtual_user_id` to Memory or `RSIClient`. `name` is 1–160 characters after trimming. Pass `base_url` for another account service. Failures raise `VirtualUserError` with `status`, `code`, and `request_id`.

### Automatic context in wrapped model calls

This section describes the current source. Earlier packages may return deletion calls to the host.

Install `cosens` and `openai` separately. Set the model provider's credentials, `COSENS_API_KEY`, and either `COSENS_REGION` or an explicit `region` (`CN`, `CN-dev`, `US`, `US-dev`):

```python
from openai import OpenAI
from cosens import cosens
client = cosens(OpenAI(), region="US")
response = client.responses.create(model="your-model", input="Hello")
```

If Memory refuses an automatic `cosens_memory_write` with HTTP 403 and `MEMORY_QUOTA_EXCEEDED`, the wrapper stops the batch and raises `ToolBatchError`. Earlier calls stay in `completed`. The refused write appears in `rejected` with `retryable=False` and `unknown_call_id` is `None`. Wait until space is available before submitting that write again. For a timeout, check the outcome of `unknown_call_id` before resubmitting. Direct `memory_write` calls still raise `MemoryError`.

The host can display `exc.rejected["message"]` or localize it using `code` and the optional `details` (`kind`, `used`, `limit`). To send the refusal to another process, serialize just the receipt. The exception chain and completed outputs can contain private data.

```python
import json
from cosens import ToolBatchError

try:
    response = client.responses.create(model="your-model", input="Remember my preference")
except ToolBatchError as exc:
    if exc.rejected is None:
        raise
    send_to_host(json.dumps(exc.rejected))
```

On Python 3.10, awaiting a cancelled task may wrap `ToolCancelled` in `asyncio.CancelledError`. Check `exc.__context__` for the original `ToolCancelled` and inspect `completed` and `unknown_call_id` before retrying.

The Agent can delete a known memory directly. It should verify the intended target and ask if uncertain. Deletion can be irreversible. Disable Memory if your application cannot allow this.

The wrapper supports Responses and Chat Completions `create`. The host supplies business tools, history and UI. The Agent can submit minimal evidence for a completed reusable task directly. It may ask if uncertain and should respect refusals. Set learning to false to disable this capability. The SDK reminds the Agent after 5,000 assistant characters or a user follow-up. Tool counts never trigger reminders. A queued execution is not a published Recipe. The SDK sends retrieved context to the model and selected learning evidence to RSI; pure CoSens tool continuations may incur additional model calls and cost.

Mixed CoSens and host tool batches return to the host. For a non-streaming response, pass its original ID and the native CoSens call to `await client.cosens.handle_tool_call(response.id, call)`. Responses calls are in `response.output`; Chat calls are in `response.choices[0].message.tool_calls`. The handler verifies the call against the returned response and uses the credentials and Recipe context bound to that invocation. Calls are retained in process for up to five minutes; duplicate IDs are rejected as ambiguous. Up to 512 handoffs are retained; when full, the response is still returned but is not registered, and the scope diagnostic reports that capacity is full. In-flight calls remain protected until they settle, even beyond five minutes. Within this process and registration, retries share the original result, including an error when the outcome is unknown. A new response ID is a new submission, not an idempotent retry: verify the original outcome before submitting again. This in-process association does not provide cross-process deduplication. If processing has already completed calls before the handoff, `ToolHandoff` supplies `response`, `request`, and `completed` receipts; inspect them before continuing. For streaming handoffs, fully consume the native event stream (or `ToolHandoff.response`) before passing the original response ID and reconstructed native call to the handler. Interrupted, failed, or partially consumed streams are not registered. Raw-response handoffs are not supported by this handler.

When `cosens(client, region=...)` receives a new user prompt, it fetches the selected identity's Memory profile and recall and the RSI Recipe catalogue concurrently, with a shared 600 ms budget. SDK release acceptance measures added overhead before the request is sent to the model against the same native request, with a P95 target of 400 ms for each language. Total first-token time is observational because it also includes provider, network and generation effects. Configure `COSENS_API_KEY` separately from the model client's API key. `virtual_user_id` selects the identity, and `memory=False` or `recipes=False` disables the corresponding requests. Retrieved data is labeled untrusted and the original request is not mutated. It travels in a synthetic tool result paired with a synthetic function call; this lowers the instruction priority of retrieved data but does not guarantee that a model will resist prompt injection. Applications must enforce their own tool and confirmation boundaries. A timeout, authentication failure, or other retrieval error is exposed in `client._cosens_scope.last_diagnostic`; successful sources are still included.

Tool continuations can reuse the context retrieved for the same user prompt through matching response and tool-call IDs, in a bounded in-process association lasting at most five minutes from the original retrieval. Streamed host handoffs, including those from the OpenAI stream helpers when creating a new response, also expose IDs to this association when the stream is consumed; raw responses do not. Unknown or expired IDs produce a diagnostic and the original request continues. The association is scoped to region, API key and virtual user. Continuations do not re-fetch context, so changes or access revocation may not be detected until the next new user prompt; a 401 or 403 observed on a new retrieval clears stored context for that identity. Provider-side history referenced by `previous_response_id` cannot be retracted and may retain earlier data.

For OpenAI `create(stream=True)` calls, the wrapper continues complete batches of CoSens tools and yields the native events from the final stream. Mixed or host-owned tool calls are left to the application. If a host handoff occurs after CoSens tools have already run, `ToolHandoff` carries `completed` receipts, the continuation `request`, and the remaining native events in `response`.

With `AsyncOpenAI`, ownership of the remaining stream transfers to `ToolHandoff.response`, even if the original stream's `async with` block exits. Consume it to the end or explicitly close it with `await handoff.response.aclose()`; otherwise its underlying HTTP connection can remain open. For example:

```python
from cosens.tools import ToolHandoff

stream = await client.responses.create(model="your-model", input="Hello", stream=True)
try:
    async with stream:
        async for event in stream:
            handle_event(event)
except ToolHandoff as handoff:
    # Use handoff.request and handoff.completed when deciding how to continue.
    try:
        async for event in handoff.response:
            handle_event(event)
    finally:
        await handoff.response.aclose()
```

For the synchronous client, the handoff owns the remaining native stream. Consume `handoff.response` even after the original stream context exits, or call `handoff.response.close()` to release it early. The OpenAI `stream` helpers also perform this automatic tool continuation for new responses while retaining their native event and context-manager interface. `responses.stream(response_id=...)` retrieves an existing response through OpenAI's native path, without CoSens enhancement; the scope diagnostic records this. Raw response interfaces do not perform automatic tool continuation or capture handoff IDs; streaming response bodies remain unread until the caller reads them.

If document submission fails after a path was uploaded, the original exception carries `file_id` and `submission_status="unknown"`; check the service before retrying. Cancellation is preserved. The file is not deleted automatically.

If the file upload response is lost or cancellation occurs during upload, the original exception has `upload_status="unknown"` and no file ID can be supplied. Do not assume the file was not stored. The SDK does not retry or delete it.


Configure `cosens(..., resolve_document=resolver, file_base_url="https://your-region-file-service")` to enable the Agent document tool. The resolver receives an opaque reference and returns a host-authorized local path (or `None` to deny); it may be async. Never resolve arbitrary model-provided paths. Supply the file service endpoint for the same configured region. The model must obtain the reference from the host and the user must ask to upload. Accepted processing is not necessarily searchable; check `recall_ready`.

The host must verify authorization for the file upload in the current request before resolving the reference. An opaque reference alone does not prove user consent. Use a request-scoped resolver or closure when authorization depends on request context.


Feedback, cancellation and clarification answers remain available through SDK methods outside the default Agent tools. The gateway SDK endpoints include: Python `agent_memory_recall`, `memory_get`, `timeline_get`, `recall_feedback`; TypeScript `agentMemoryRecall`, `memoryGet`, `timelineGet`, `recallFeedback`. The original `memory_recall` / `memoryRecall` remains the REST recall API. Feedback must use the actual `recall_id` and memory UUIDs from a recent agent recall response; never invent them. Calls accept the same regional endpoint, API key and Virtual User selection as other Memory functions.

The wrapped client reuses its successful profile response for up to five minutes per credential, region and virtual user. Memory recall and recipe lists are retrieved for each new user input. Memory write/delete performed through this client invalidate the profile cache, including when the write result is uncertain. Changes made through another client or standalone API become visible when the cache expires.

### Memory and learning reminders

The wrapper counts Unicode code points in completed assistant text visible in the request. At 5,000 it sends one combined memory and learning reminder and resets the count. Only available capabilities are mentioned. A new user message after a reply also prompts a check. Overlapping checks share one reminder. Follow-ups, tool results, memory writes and learning submissions do not reset the character count. Retrieved context does not count. The SDK uses the next existing model request and never starts training on a timer. Supply the conversation history for cumulative counting. Provider-only history and truncated turns cannot be counted. Saving a preference and learning a Recipe are independent.

Keep a reference to the wrapped stream when stopping early. Its `completed` property retains tool receipts after close. Check these receipts before retrying a write.

### When Recipe access changes

If the client observes a 401 or 403 while listing or reading Recipes, discard pending learning requests that depend on an earlier Recipe read. After access is restored, read the Recipe again before starting a new request.
