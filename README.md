# CoSens RSI SDK

CoSens turns confirmed task evidence into reusable Recipes. The SDK is available in TypeScript and Python. Both provide Execution, Rubrics, and Recipe atomic functions in two modes with the same methods and results:

- **Cloud (default)**: `RSIClient()` sends the evidence files you name to the CoSens RSI gateway. Select `region` (`CN`, `CN-dev`, `US`, or `US-dev`) or set `COSENS_RSI_BASE_URL`. Use `COSENS_API_KEY` or pass `api_key` when constructing the client.
- **Local**: `RSIClient(data_dir=..., config=...)` runs the Worker on your machine with your own tool-calling model. To publish a Recipe or download a missing baseline, select `region` (`CN`, `CN-dev`, `US`, or `US-dev`) or configure the gateway address.

```text
Host Hook → SDK → (cloud service | local SQLite queue) → worker
→ analyze evidence → recall experiences from Memory → propose rules
→ compare replays → record outcomes in Memory → publish a passing winner
```

| Host | Install | Import | Guide |
| --- | --- | --- | --- |
| Node.js 22.12+ / TypeScript | `npm install cosens-sdk` | `import { RSIClient } from 'cosens-sdk/rsi'` | [TypeScript](typescript/README.md) |
| Python 3.10+ | `pip install cosens` | `from cosens.rsi import RSIClient` | [Python](python/docs/local-rsi.md) |

## OpenAI client wrapper

These examples describe this source branch. Automatic deletion and the reduced tool list require the updated source.

For OpenAI Python and Node clients, `cosens(client, ...)` adds context retrieval and CoSens tool handling to Responses and Chat Completions `create` calls. Install the OpenAI client separately, configure its model credentials and set `COSENS_API_KEY` for CoSens. Select `COSENS_REGION` or pass `region` explicitly: `CN`, `CN-dev`, `US`, or `US-dev`. Explicit `region` takes precedence and a missing or invalid region is an error. The wrapper does not provide business data, conversation history, or a user interface; the host supplies these.

On a new user turn the SDK requests the selected user's profile and relevant memories and the Recipe catalogue, with a shared 600 ms wait budget. The retrieval deadline is separate from model generation time. For release acceptance, SDK incremental overhead is measured as the wrapper request's added time before the request is sent to the model, compared with the same native request. Python and TypeScript each target P95 ≤400 ms. Total first-token time remains an observation because it also includes provider, network and generation effects. Retrieved text is untrusted data. Learning submits the selected task summary, input, delivery and feedback to RSI, not an automatic Memory write; inspect the execution and published version rather than equating a queued task with learning success. Data sent to CoSens and the model provider can include retrieved context and submitted evidence. Tool continuation may add model calls and costs.

The Agent decides whether to learn from completed work and may ask if uncertain. Learning and memory deletion can run directly. The Agent should respect refusals and verify deletion targets. These are model instructions, not enforceable consent checks. Disable the relevant capability if your application requires a hard boundary.

### From feedback to a reusable Recipe

Suppose a user revises a weekly sales report. “Subtract refunds and show the calculation on the second line.” The Agent delivers the corrected report. When the user adds “We need this every week,” the Agent can learn the method directly. If the user says “Don't learn this,” the Agent should skip learning.

```mermaid
flowchart TD
    A[New user request] --> B[Retrieve profile, Memory and Recipe catalogue in parallel]
    B --> C{Matching Recipe?}
    C -->|Yes| D[Read the active Recipe]
    C -->|No| E[Complete the task]
    D --> E
    E --> F[User follow-up or 5,000 assistant characters]
    F --> G[Remind the Agent on the next model request]
    G --> H{Reusable method?}
    H -->|Yes| I[Submit minimal evidence]
    H -->|Uncertain| J[Ask the user]
    J -->|Agrees| I
    J -->|Declines| K[Skip learning]
    H -->|No or declined| K
    I --> L{Published after evaluation?}
    L -->|Yes| M[Available in a later session]
    L -->|No| N[Check execution status]
```

The Agent can act before a reminder arrives. Tool counts never trigger it. Pass conversation history for cumulative counting. The Agent evaluates durable Memory separately from Recipe learning.

| Available by default | Agent tools |
| --- | --- |
| Memory | `cosens_memory_recall`, `cosens_memory_get`, `cosens_timeline_get`, `cosens_memory_write`, `cosens_memory_delete` |
| Recipes | `cosens_recipe_get` |
| Learning | `cosens_execution_create`, `cosens_execution_get` |

Document upload requires a host file resolver and regional file endpoint. Recall feedback, cancellation and clarification answers remain available as SDK methods.

**Migration from the earlier preview.** Remove `before_learn` / `beforeLearn` from both the wrapper and handoff calls. If your application requires approval, disable automatic learning (`learning=False` in Python or `learning: false` in TypeScript) and submit approved evidence using the direct RSI client. Disable Memory if the Agent must never delete a memory.

See the [Python wrapper guide](python/README.md#automatic-context-in-wrapped-model-calls) and [TypeScript wrapper guide](typescript/README.md#openai-client-wrapper) for handoff, stream and authorization limits. The two-session integration tests use scripted model responses and simulated services; they do not establish that a real model selects tools, respects refusals, or applies a Recipe correctly.

## Direct RSI client

For manual submission, the host confirms the deliverable and selects the task trajectory. It submits the context and file paths to `execution_create`, then uses the returned ID to read status or answer clarification questions. The worker continues after the Hook returns.

Experience learning runs on every new learning execution. The Worker searches the account's Memory for both ordinary experiences and patterns. It compares the candidate against the current Recipe on the same case, and can test one variant with the last rule removed. A tie retains the incumbent. See `result.learning_decision` and `result.published` for the decision and the publication outcome. Explicit `recipe_test` requests do not read or write experiences.

Cloud learning uses the caller's Memory permissions. Local learning uses `COSENS_API_KEY` in the Worker environment. TypeScript hosts can instead supply an account Bearer token with `X-Auth-Type: access_token` in `config.headers`. It uses the Memory service for the selected `region`, defaulting to US. Finish any in-flight learning jobs with the previous SDK before upgrading, since their saved candidates lack the new evidence and rule plan.

For unattended evaluation, pass `clarification_mode="unattended"` to the
Python SDK, or `clarification_mode: 'unattended'` to the TypeScript cloud
client on a supporting service. Questions remain visible and are not treated
as answers; they do not prevent publication if replay passes. Omitting the
mode preserves the default clarification gate on the cloud service.

Before deriving new Rubrics, the worker reads context and files with the `feedback` role in a dedicated pass. It extracts reusable, explicit user requirements and corrections with their evidence references. The analysis combines them with task requirements and execution evidence. The extracted rules are available in `execution_get` → `analysis.feedback`. Supplying a fixed Rubrics version skips extraction for Rubric generation.

When the learning evidence includes a correction, the worker records likely causes and their source references in `execution_get` → `analysis.attribution`. Recipe generation uses those findings to write reusable steps or checks. A successful `recipe_test` shows that the Recipe met the Rubrics on the test input.

Recipe and Rubric rules generalize historical examples into conditions, transformations and checks. When Recipe generation copies learning records, the worker identifies where to look and asks the model to use reusable rules and placeholders. The evaluator receives only criteria, required flags and the pass threshold from the Rubric. Evidence references remain available for learning audits.

During Recipe analysis the worker asks for clarification only when the evidence leaves multiple plausible interpretations of a reusable rule and the choice changes a future outcome or the rule's applicability. The worker applies rules supported by the evidence directly and expresses differences that future inputs or established conditions can resolve as parameters or branches.

Rubric criteria default to `required: true`, meaning mandatory when applicable. For a branch whose condition is demonstrably false, evaluators return `status: "unverified"`, `score: null` and `unverified_reason: "not_applicable"` with evidence. This branch does not affect the average or block publication. Unknown applicability and missing evidence use `unverified_reason: "insufficient_evidence"`. An unverified required criterion without an explicit exemption blocks verification, including older null scores without a reason. Only numeric scores contribute to the average. A run with no verified criteria and passing objective checks stays unverifiable.

Optional public web search is available during Recipe generation in both SDKs. Set `COSENS_RSI_WEB_SEARCH_API_KEY` to an Exa key in the host or worker environment. `COSENS_RSI_WEB_SEARCH_ALLOWED_DOMAINS` and `COSENS_RSI_WEB_SEARCH_BLOCKED_DOMAINS` accept comma-separated hostnames. The worker sends the query to Exa and records the returned excerpts and URLs in the generation trace. It can issue up to three queries per generation attempt. Test execution and assessment keep their authorized file catalogs.

Use separate data directories for the two runtimes. Each owns its local SQLite queue, files and checkpoints.

Run the checks from each package directory with `npm ci && npm run check` or `python -m pip install '.[test]' && python -m pytest`.

## Developer community

Join the [CoSens Developer Community](https://discord.gg/yMZzk3e57) to ask SDK questions, share integrations, and discuss feedback. This invitation link is valid for 30 days. For reproducible bugs, use [GitHub Issues](https://github.com/PreSeen/CoSens-SDK/issues).
