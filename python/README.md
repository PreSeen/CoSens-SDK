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

The model must support OpenAI-compatible Chat Completions and tool calls. For cloud Recipe operations from a local client, pass `region="CN"`, `region="CN-dev"`, `region="US"`, or `region="US-dev"` to `RSIClient`. The SDK selects the gateway from `config.rsi_base_url`, then `region`, then `COSENS_RSI_BASE_URL`. Use `config.headers` to authorize those operations. Local `execution_create()` can download a missing published Recipe before queuing an update, and `recipe_reference.recipe_version_id` can pin the baseline. After rotating the model key, create a Client with the same data directory and `config.credential_scope` and the new `api_key`. `rsi.recover()` resumes that account's unfinished work with the new Client settings, and `rsi.recover(recipe_id=recipe_id)` limits recovery to one SDK Recipe. Local Recipe reads include a `storage_path` relative to `data_dir`. See the [atomic API and Hook lifecycle](docs/local-rsi.md) and the [Python Hook example](examples/05_rsi_sdk_v2.py).

### Virtual User selection

For cloud RSI, use `RSIClient(virtual_user_id="vu_...")` to bind this client to a Virtual User. The option sets the `X-Virtual-User-Id` request header, which is how the service identifies the Virtual User. Use separate clients for separate Virtual Users. Local RSI does not accept this option. Memory's `memory_recall`, `memory_ingest`, `get_memory_items`, and `get_memory_job` take an optional `virtual_user_id` per call. `get_memory` and `get_memory_experience` do not support Virtual User selection and reject it. Calls without a selection use the authenticated account. The server checks each caller's current grant; availability depends on the service deployment.

For a different Memory deployment, pass both `base_url` (the HTTPS Memory API URL, including its deployment-specific path) and `api_key` to any Memory function: `memory_recall`, `memory_ingest`, `get_memory_items`, `get_memory_job`, `get_memory_experience`, or `get_memory`. For example, `await memory_recall(query="...", base_url="https://memory.example/memory", api_key="...")`. The explicit key is used only for that call; the configured URL cannot contain credentials, a query, a fragment, or path traversal, and redirects are not followed.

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
