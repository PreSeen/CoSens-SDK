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
| Python 3.10+ | `pip install cosens-sdk` | `from cosens.rsi import RSIClient` | [Python](python/docs/local-rsi.md) |

The host confirms the deliverable and selects the task trajectory. It submits the context and file paths to `execution_create`, then uses the returned ID to read status or answer clarification questions. The worker continues after the Hook returns.

Experience learning runs on every new learning execution. The Worker searches the account's Memory for both ordinary experiences and patterns. It compares the candidate against the current Recipe on the same case, and can test one variant with the last rule removed. A tie retains the incumbent. See `result.learning_decision` and `result.published` for the decision and the publication outcome. Explicit `recipe_test` requests do not read or write experiences.

Cloud learning uses the caller's Memory permissions. Local learning needs `COSENS_API_KEY` in the Worker environment. It uses the Memory service for the selected `region`, defaulting to US. Finish any in-flight learning jobs with the previous SDK before upgrading, since their saved candidates lack the new evidence and rule plan.

For unattended evaluation, pass `clarification_mode="unattended"` to the
Python SDK, or `clarification_mode: 'unattended'` to the TypeScript cloud
client on a supporting service. Questions remain visible and are not treated
as answers; they do not prevent publication if replay passes. Omitting the
mode preserves the default clarification gate on the cloud service.

Before deriving new Rubrics, the worker reads context and files with the `feedback` role in a dedicated pass. It extracts reusable, explicit user requirements and corrections with their evidence references. The analysis combines them with task requirements and execution evidence. The extracted rules are available in `execution_get` → `analysis.feedback`. Supplying a fixed Rubrics version skips extraction for Rubric generation.

When the learning evidence includes a correction, the worker records likely causes and their source references in `execution_get` → `analysis.attribution`. Recipe generation uses those findings to write reusable steps or checks. A successful `recipe_test` shows that the Recipe met the Rubrics on the test input.

Recipe and Rubric rules generalize historical examples into conditions, transformations and checks. When Recipe generation copies learning records, the worker identifies where to look and asks the model to use reusable rules and placeholders. The evaluator receives only criteria, required flags and the pass threshold from the Rubric. Evidence references remain available for learning audits.

During Recipe analysis the worker asks for clarification only when the evidence leaves multiple plausible interpretations of a reusable rule and the choice changes a future outcome or the rule's applicability. The worker applies rules supported by the evidence directly and expresses differences that future inputs or established conditions can resolve as parameters or branches.

Rubric criteria whose conditions are absent from a test are recorded as `status: "unverified"` with `score: null`. Only verified criteria contribute to the score. A missing required score blocks promotion during learning. A test with no verified criteria and passing objective checks stays unverifiable. A scenario left unverified does not trigger a new Recipe round.

Optional public web search is available during Recipe generation in both SDKs. Set `COSENS_RSI_WEB_SEARCH_API_KEY` to an Exa key in the host or worker environment. `COSENS_RSI_WEB_SEARCH_ALLOWED_DOMAINS` and `COSENS_RSI_WEB_SEARCH_BLOCKED_DOMAINS` accept comma-separated hostnames. The worker sends the query to Exa and records the returned excerpts and URLs in the generation trace. It can issue up to three queries per generation attempt. Test execution and assessment keep their authorized file catalogs.

Use separate data directories for the two runtimes. Each owns its local SQLite queue, files and checkpoints.

Run the checks from each package directory with `npm ci && npm run check` or `python -m pip install '.[test]' && python -m pytest`.
