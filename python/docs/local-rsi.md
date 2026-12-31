# CoSens RSI SDK 接口文档

云端模式默认启用，本地模式使用 SQLite schema v10。`recipe_get()` 返回 Recipe 文件的 `storage_path`。TS 从 `cosens/rsi` 导入，Python 从 `cosens.rsi` 导入。

```text
Agent 启动 → recover()
任务开始 → recipe_list() → Agent 选择可用版本 → recipe_get(recipe_id, version_id)
交付确认 → execution_create（上下文和文件）
查看任务卡片 → task_list() → task_get(task_id)
召回经验 → 生成候选并对照回放 → 预检反馈 → 激活胜出的版本 → 写回验证结果
澄清完成 → SDK 冻结最终 ZIP → App 按 task_id 调用 recipes_upsert
```

## 初始化

### 云端模式（默认）

TS 可用 `new RSIClient({ mode: "cloud", region: "CN" })`，Python 可用 `RSIClient(region="CN")`。无参构造从环境变量读取网关和凭证。

| 参数 | 必填条件 | 类型、默认值和用途 |
| --- | --- | --- |
| `mode` | TS 传云端配置对象时必填。Python 选填。 | 取值 `"cloud"`。无参构造默认选择云端。 |
| `api_key` | 选填。有可用凭证才能发起调用。 | 非空字符串，省略时读取 `COSENS_API_KEY`。 |
| `region` | 未设置 `COSENS_RSI_BASE_URL` 时必填。 | `"CN"` 使用 `https://friday-rsi-cn.stardust-ai.com/api/rsi`，`"US"` 使用 `https://rsi.cosens.ai/api/rsi`，`"CN-dev"` 使用 `https://friday-memeory-dev.rosettalab.top/api/rsi`，`"US-dev"` 使用 `https://rsi-dev.cosens.ai/api/rsi`。省略时读取 `COSENS_RSI_BASE_URL`。SDK 通过网关的 `/api/rsi` 前缀调用 `/executions` 等业务路由。 |

TS 也可以直接 `new CloudClient({ api_key, region })`，Python 可以直接构造 `CloudRSIClient(api_key=..., region=..., timeout=..., transport=...)`。省略 `api_key` 或 `region` 时分别读取 `COSENS_API_KEY` 或 `COSENS_RSI_BASE_URL`。自定义网关应使用无内嵌凭证、查询参数或锚点的 HTTP(S) 地址。TS 的 `CloudClient` 提供 `request(method, path, options?)`，其中 HTTP 方法 `method` 和相对 API 路径 `path` 必填，`options.body` 和 `options.params` 选填。TS 云端请求超时为 60 秒。Python 的 `timeout` 默认 60 秒，`transport` 默认 `None`，可传自定义 HTTPX transport。

学习由 CoSens 服务端执行。SDK 上传 `evidence` 中列出的文件和选填的 `recipe_reference` 文件，单次编码后 JSON 请求体上限为 10 MiB。

### 本地模式

TS 用 `new RSIClient({ data_dir, model_id, api_key, base_url, region, config })`。Python 用 `RSIClient(data_dir=..., model_id=..., api_key=..., base_url=..., region=..., config=...)`，可显式传 `mode="local"`。只读查询可只传 `data_dir`，也可同时传 `config: null`（TS）或 `config=None`（Python）。只上传已有任务时，可用 `data_dir`、`config.headers` 和 `region` 初始化。

| 参数 | 必填条件 | 类型、默认值和用途 |
| --- | --- | --- |
| `data_dir` | 必填。 | TS 为路径字符串，Python 可传字符串或 `Path`。它是 SQLite、文件快照和 Recipe 文件的保存根目录。 |
| `model_id` | 运行本地 Execution 时必填。 | 非空字符串，传入模型请求体的 `model` 字段。 |
| `api_key` | 运行本地 Execution 时必填。 | 模型 API Key，SDK 将它作为 Bearer token 发送。 |
| `base_url` | 运行本地 Execution 时必填。 | 支持工具调用的 OpenAI 兼容模型服务地址。 |
| `region` | 选填。 | 为云端 Recipe 上传和下载选择网关。可取 `"CN"`、`"CN-dev"`、`"US"` 或 `"US-dev"`，与云端模式使用同一映射。 |
| `config` | 选填。 | 本地运行和 Recipe 云端读写选项。 |
| `config.headers` | 选填，省略等同 `{}`。 | 本地 SDK 查找、下载和上传云端 Recipe 时使用的 HTTP 请求头，键和值都是字符串。 |
| `config.rsi_base_url` | 选填。 | 自定义 RSI 网关地址。网关选择顺序为 `config.rsi_base_url`、`region`、`COSENS_RSI_BASE_URL`。以 `/api/rsi` 结尾的地址原样使用，其他地址（包括以 `/api`、`/api/v1` 或 `/v1` 结尾的地址）由 SDK 追加 `/api/rsi`。 |
| `config.credential_scope` | 选填。需要在 token 刷新后自动匹配同账号任务时传入。 | 宿主为已认证账号指定的稳定非空标识。同账号刷新 token 时沿用该值，共用 `data_dir` 的不同账号使用不同值。SQLite 保存标识的哈希。 |
| `config.auto_start` | 选填，默认 `true`。 | 为 `true` 时入队后自动调度 Worker，为 `false` 时由宿主调用 `recover()`。 |
| `config.max_tokens` | 选填。 | 正整数，限制单次模型调用的输出。省略时由模型服务决定。 |
| `config.timeout` | 选填。 | 秒数，默认 120，有效范围为大于 0 且不超过 3600。 |

本地 RSI 在 Python 和 TypeScript 中对 `gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6.3`、`gpt-6.3-sol`、`gpt-6.3-astra` 及带提供商前缀或日期后缀的变体使用 `<base_url>/responses`，其他模型默认使用 `<base_url>/chat/completions`。Python 也可以用完整的 `/responses` 或 `/chat/completions` 地址指定协议，失败时不切换接口。Python 发送流式请求，Responses 支持 SSE 完成事件和完整 JSON 响应。模型返回 HTTP 错误时，TypeScript 的 `execution_get()` 可能在 `error.upstream_error` 返回上游错误代码、类型、参数和请求 ID。

两版 SDK 使用 `Authorization: Bearer <api_key>`、`Content-Type: application/json` 和 SDK 的 `User-Agent`。模型 Key 只在 Client 和 Worker 进程使用，SQLite 只保存匹配标识。

更换模型 Key 后，用原 `data_dir` 和 `config.credential_scope`、新的 `api_key` 创建 Client，再调用 `recover()`。Worker 接手时使用本次 Client 的模型、地址、凭证、超时和输出预算。历史上依赖 `RSI_MODEL_API_KEY` 的执行仍可通过原环境变量恢复。TS 可通过 `RSI_NODE_EXECUTABLE` 指定 Worker 的 Node 可执行文件。

## 业务接口

TS 的创建和测试参数放在一个对象内，Python 的字段用关键字传入。读写已有对象时，两版先传对象 ID。TS 直接把 `evidence` 对象传给追加接口，并把澄清和版本归档的字段放在 ID 后的参数对象内。Python 使用关键字。`recipe_get` 和 `rubrics_get` 的第二项在 TS 中是位置参数，在 Python 中使用关键字。

| 方法 | 必填参数 | 选填参数 | 返回与用途 |
| --- | --- | --- | --- |
| `execution_create` | `evidence`（对象）、`idempotency_key`（非空字符串） | `recipe_reference`（对象）、`clarification_mode`（默认 `"required"`）。 | 排队创建 Execution，返回执行的 `id` 和关联的 `recipe_id`。 |
| `execution_get` | `execution_id`（字符串） | 无 | 读取名称、阶段、进度、问题、测试结果和错误。 |
| `execution_list` | 无 | `query`，提供时须含 `execution_ids: string[]`（Python 为 `list[str]`）。 | 返回 Execution 列表。 |
| `task_list` | 无 | 无 | 本地模式。每个任务返回一条卡片摘要，包含当前执行的状态、进度和待答问题数量。 |
| `task_get` | `task_id`（首次 Execution ID） | 无 | 本地模式。返回任务 ID、Recipe 和版本 ID、最终 ZIP 路径、当前执行及历次澄清问答。 |
| `task_restart` | `task_id`、`idempotency_key` | `evidence`（新材料）。 | 本地模式。创建后续 Execution，从分析开始，保留原执行的历史。 |
| `execution_append_evidence` | `execution_id`（字符串）、`evidence`（对象） | 无顶层选填项。`evidence` 字段要求见下表。 | 给进行中的 Execution 追加证据并重新分析。 |
| `execution_cancel` | `execution_id`（字符串） | 无 | 取消排队或进行中的 Execution。 |
| `execution_clarification_answer` | `execution_id`、`question_id`（字符串）、`question_revision`（正整数）、`answer`（非空文本或非空选项 ID 数组） | 无 | 提交单题答案，返回原执行 ID 和可空的子执行 ID。 |
| `rubrics_get` | `recipe_id`、`recipe_version_id`（均为字符串） | 无 | 按 Recipe 版本读取生成时采用的评分标准。返回 Rubrics 对象和 `selected_version`。 |
| `recipe_list` | 无 | `query`，提供时须含 `recipe_ids: string[]`（Python 为 `list[str]`）。 | 返回首次学习条目和现有 Recipe 的摘要。 |
| `recipes_upsert` | 本地模式传 `task_id`。云端模式传 ZIP 路径或 `file://` URI。 | `recipe_id`、`idempotency_key`。云端 ZIP 上传也可指定 `rubrics`。 | 上传 ZIP 并返回正式的 `recipe_id`、`recipe_version_id`。本地模式同步更新 SQLite 中的 ID。 |
| `recipe_download` | `recipe_id`、`recipe_version_id`（TS 第二个位置参数对应版本 ID） | 无 | 云端模式返回指定版本 ZIP 的短期签名 URL，客户端可使用该链接直接下载。 |
| `recipe_get` | `recipe_id`（字符串） | `version`（`"active"`、`"latest"` 或版本 ID，默认 `"active"`） | 返回 Recipe 和 `selected_version`。 |
| `recipe_test` | `execution_id`、`recipe_id`、`version_id`、`rubrics_version_id`（均为字符串） | 无 | 在活动 Execution 内安排指定版本测试。 |
| `recipe_version_set_archived` | `recipe_id`、`version_id`（字符串）、`archived`（布尔值） | 无 | `true` 归档版本，`false` 恢复最近发布的版本。返回两个 ID 和归档状态。 |
| `recipe_set_archived` | `recipe_id`（字符串）、`archived`（布尔值；TS 传 `{ archived }`） | 无 | `true` 归档整个 Recipe：它从 `recipe_list` 中消失，不能再作为基础版本学习或测试。`false` 恢复。版本和执行记录都保留。返回 `recipe_id` 和归档状态。 |

### 经验学习

交付确认后，直接调用 `execution_create`。每次学习都会读写当前账号的 Memory。云端由 Worker 使用本次调用者的授权。本地 Worker 使用 `COSENS_API_KEY`，按创建任务时的 `region` 访问 Memory，省略区域时使用 US。模型的 `api_key` 只用于模型调用。运行学习任务需要对应账号的 Memory 读写权限。

普通经验和带有模式的经验共用 Memory 的记录、检索、列表和详情。经验模式在记录的 `pattern` 字段中保存状态、版本、复现次数、根因和副作用。Python 使用 `memory_experience_search(query=...)`、`get_memory_items()` 和 `get_memory_experience(experience_id)` 查询。搜索同时返回普通经验和已有模式。若当前证据支持普通经验的场景和动作，SDK 可在保留两者及原有结果的前提下，为同一 ID 添加模式。原始记忆片段仍通过 `memory_recall` 查询。

SDK 用评分项描述查询 Memory，最多召回 8 条经验。生成器结合当前学习材料提取最多 6 条有证据的模式，并生成最多 4 条条件规则。执行器只接收编译后的 Recipe、评分要求和获准回放的输入。经验 ID、证据引用和历史评价留在学习侧。

如果宿主已确认当前交付使用了哪些 Memory 片段，可在创建时提交 `evidence.episode_uuids`。SDK 将这些引用随任务保存，在澄清续跑和重启时保留。提交相同幂等键时，来源列表必须一致。经验写回会附带实际评测的 `recipe_id`、`recipe_version_id` 和宿主提交的来源列表。移除规则后取得改进时，被移除规则的反馈关联包含该规则的候选版本。Memory 校验片段归属。

经验模式的 `history` 按修订倒序提供至多八条先前带规则的归因。当前一次没有结论时，生成器仍可核对之前的正负反馈。未发布只表明该候选未被采用。历史只供学习参考，不能充当本轮证据。若模型为同一模式另起标签，只有类型、场景、根因和动作全部相同且唯一命中本次召回时才沿用原修订。多个同名候选需要明确指定经验 ID。

检索结果的可选 `context` 包含关联的记忆片段、实体和其他经验 ID。生成器将它们作为历史参考，当前规则仍须引用本次学习材料。SDK 不会从这些检索结果、文件定位符或模型输出推断本次交付的来源 ID。

每条新规则必须说明适用条件 `when`、不同的排除条件 `do_not_apply_when` 和动作 `instruction`。三者一起进入 Recipe 和逐条归因。任意一处变化都视为规则变更。历史经验里的环境限制仅供参考，当前任务、宿主能力和工具实际结果优先。只记录 `scripts_disabled`、`package_read_only` 和 `strict_json` 等已知限制，不把工具报错写入经验。

首次学习要求回放通过。更新时，候选和原版本使用同一份当前任务输入、评分标准和客观检查。候选必须通过且已评分的单项不能下降，原版本通过时还要求总分提高。当前的适用条件自动组成描述。生成器提供的自由文本不进入执行正文，正文只包含宿主约束和保留的原子规则。已有包资源仍按原路径暂存。

首次学习最多验证两个私有子集。更新时，原版通过且满分或所有规则都没有变化时跳过额外回放。其余情况如果出现单项退化，模型可通过前后工具名、评分证据摘要和检查结果提议移除一组规则。优先测试该组合，再尝试只保留针对失败的规则、逐条移除等候选。每轮更新最多回放四个不同子集，精简版胜出即可停止。一组规则共同移除的效果不能归给组内单条规则。删除唯一规则的私有对照只用于归因，不发布空规则版本。若拟替换原版的优势仅来自模型评分，另用新工作区各复测一次候选和原版。首次学习靠删去规则才胜出时，比较精简版和完整版。复测未能再次胜出就不发布。复测与逐条归因单独保存，均不增加公开的测试记录。只有胜出的精简版本会成为正式候选。连续两轮没有读到新证据或进入末轮时，评估器只能提交评分。必评项不可验证时停止发布。

只有完整版本发布、单一来源的规则有独立正向证据且没有相反证据，才能将对应经验标为已验证。平局、多来源或证据不足不会把已有验证抹掉。仅有一次模型评分支持移除时，记录为疑似有害 `suspected_harmful`。只有对应的确定性检查从失败转为通过，或精简版复测再次胜过完整版，才记为 `harmful`。

查看 `result.learning_decision` 区分 `promote`（选中候选）、`keep`（未选中候选）和 `no_action`（沿用原版本，跳过回放）。用 `result.published` 确认实际发布结果。按 `test_results[].version_id` 匹配各版本评分。显式调用 `recipe_test` 不触发经验读写。

发布前按整批事件预检，发布确认后提交同一批次。Memory 在一个数据库事务中更新经验、事件及图投影任务。预检不锁定未来版本，跨服务操作仍可能在发布后失败。`result.feedback_pending=true` 表示发布已确认，经验回执尚未确认。核对错误码再处理，版本冲突不能直接覆盖。

### 回放工具的重复操作

执行器按轮检查证据读取、文件读写的返回内容和路径。整轮没有新结果时，提醒模型总结或修正。连续两轮没有新结果时，轨迹记录 `stop_reason=repeated_tool_results`，停止继续请求模型，保留文件供原有校验和独立评分使用。停止本身不代表任务完成。脚本可能改变工作区，因此调用脚本后重新记录文件和证据结果。

### 确定性 JSON 校验

例如提交 `{"path":"confirmed.json","role":"artifact","verify_json_as":"report.json"}`。SDK 将已确认的交付件冻结为本次回放的参考。执行器无法读取参考文件。新生成的 Recipe 会明确要求 JSON 交付件只包含原始 JSON，不加 Markdown 代码围栏或解释。生成时还会提示保留任务指定的字段集合，额外分析单独交付，随输入变化的键保持动态。移除单条规则的对照也保留纯 JSON 要求。宿主将新输出和参考文件逐项比较，对象字段顺序和空白可以不同，数组顺序、字段集合、值及类型必须一致。整数与小数表示分开校验。输入必须是键唯一的 UTF-8 JSON。每次提交同一路径只能声明一次，后续补充的同路径参考覆盖旧参考。

`test_results[].checks` 中的 `json_equals` 仅返回路径与通过状态。即使模型评分为 1，缺失输出、格式无效或内容不同仍会阻止发布。开放式交付省略该字段。此检查用于已确认交付的当前输入回放，其他输入需要单独提供对应交付件。

### `execution_create()` 的材料参数

| 参数 | 必填条件 | 类型和用途 |
| --- | --- | --- |
| `idempotency_key` | 必填。 | 非空字符串。同一请求重试用同一个键。 |
| `evidence.context_path` | 必填。 | 上下文文件路径。 |
| `evidence.files` | 本地模式和 TS 云端模式必填。Python 云端模式可省略，默认 `[]`。 | 文件项数组，无附加文件时传 `[]`。本地模式下，附加文件与参考 Recipe、`input_text` 生成的文件合计最多 1000 个。 |
| `evidence.created_at` | 云端模式选填，也用于 `execution_append_evidence()`。 | 材料的原始创建时间，使用带 `Z` 或 UTC 偏移的 ISO 8601 日期时间。原始时间未知时省略。 |
| `evidence.episode_uuids` | 选填，仅用于 `execution_create()`。 | 当前账号下已知的来源片段 UUID 数组，最多 16 个，不能重复，每个 1 至 256 字符。未知时省略。 |
| `evidence.input_text` | 选填，仅用于 `execution_create()`。 | 用于回放的用户原文。须含非空白字符且不能含 NUL。SDK 将原文保存为 UTF-8 的 `task-input.txt`，角色为 `input`。 |
| `evidence.files[].path` | 每个文件项必填。 | 本地文件路径。 |
| `evidence.files[].role` | 每个文件项必填。 | 取值 `input`、`artifact`、`reference` 或 `feedback`。 |
| `evidence.files[].verify_json_as` | 选填，仅适用于 `artifact`。 | 对于答案唯一的 JSON 交付件，传入回放应生成的相对文件路径，如 `report.json`。 |
| `recipe_reference` | 选填，Python 可传 `None`。 | 对象，指定一份供首轮生成参考的 Recipe。 |
| `recipe_reference.path` | 提供参考对象时必填。 | 参考 Recipe 的本地文件路径，支持直接使用已有版本的 `RECIPE.md`。 |
| `recipe_reference.recipe_id` | 选填。 | 字符串。传入时关联已有 Recipe，新版本归到该 ID。省略或在 Python 中传 `None` 时，使用参考文件学习并新建 Recipe。 |
| `recipe_reference.recipe_version_id` | 本地模式选填。使用时须同时提供 `recipe_id`。 | 指定更新的基准版本。 |

聊天记录可保存成 UTF-8 的 `context.json`，并将路径传给 `evidence.context_path`。使用 OpenAI Chat Completions 的 `messages` 数组，按对话顺序保留原始角色和内容。

```json
{
  "messages": [
    {"role": "user", "content": "按月汇总 sales.csv，并生成 report.md。"},
    {"role": "assistant", "content": "已生成 report.md。"},
    {"role": "user", "content": "确认。下次汇总时请排除退款。"}
  ]
}
```

纯文本 UTF-8 上下文同样可用。需要回放的当前任务指令通过 `evidence.input_text` 单独传入。

桌面端通过 `<host>-authoring:<id>` 提交的当前任务优先使用 `evidence.input_text`。未提供时，回放从首次提交的对话快照中提取已完成的用户请求。单独要求创建 Recipe 时沿用上一轮业务任务，创建消息自带数据时保留本轮输入。有多轮业务请求时，分析阶段按语义选择同一任务所需的历史轮次，SDK 校验轮次编号，再从原始快照按时间顺序拼接这些请求和本轮要求。原文直接进入执行器和评测器的任务说明，纯文本场景的文件目录可以为空。无法确定业务请求且没有可用输入文件时，评测结果为 `unverifiable`，原因记录在 `test_results[].reason` 中。

`recipe_reference` 在创建时提供。普通本地参考文件的正文用于首轮生成，本地 Execution 的 `evidence` 用 `role="recipe"` 标识对应的快照。普通历史材料使用 `role="reference"`。

在新设备上更新云端 Recipe 时，传入正式 `recipe_id`。如果本地缺少基准版本，SDK 会从配置的 RSI 网关查询当前已发布且可用的版本，校验 ZIP 并保存包内全部文件，然后用包内的 `RECIPE.md` 创建任务。提供 `recipe_version_id` 时锁定该版本。若版本缺少本地记录并且云端已切到其他可用版本，SDK 返回版本冲突。下载依次使用 `config.rsi_base_url`、`region` 或 `COSENS_RSI_BASE_URL` 选择网关，并通过 `config.headers` 或 `COSENS_API_KEY` 认证。本地模型 Key 留在模型调用链路。

SQLite 采用包的正式 Recipe ID 和版本 ID，并保存云端关联。缓存就绪后可以离线使用该版本。生成的新版本保留基准版本的资源，测试时可以使用这些资源。新产物仍通过 `recipes_upsert()` 将新版本写入同一个云端 Recipe。

```ts
const run = await client.execution_create({
  idempotency_key: 'delivery-42',
  evidence: {
    context_path: contextPath,
    files: [],
  },
  recipe_reference: { path: previousRecipeFile, recipe_id: recipeId },
});
```

```python
run = client.execution_create(
    idempotency_key="delivery-42",
    evidence={
        "context_path": context_path,
        "files": [],
    },
    recipe_reference={"path": previous_recipe_file, "recipe_id": recipe_id},
)
```

`execution_append_evidence()` 的 `evidence` 使用相同的 `files`、`path` 和 `role` 规则，角色限于 `input`、`artifact`、`reference`、`feedback`。追加时 `context_path` 选填：上下文有变化时传入改写后的完整上下文；未变化时省略。传入的上下文与该 Execution 最近一次保存的上下文逐字节相同时，SDK 不再重复保存。`context_path` 和 `files` 至少提供一项。`task_restart()` 的 `evidence` 遵循同样规则。分析只读取最近一次保存的上下文。

本地完整文本上下文随 `context_path` 创建快照，无固定单文件或批次大小上限。Agent 通过 `read_evidence(locator, offset?, limit?, query?)` 读取，每页最多 8192 字符。按 `next_offset` 继续读取，或用 `query` 从指定位置查找下一处精确匹配。分析阶段共享 32,768 字符的页面正文预算，按实际送达模型的文本范围判断进度。连续两轮未读到新内容时，只允许提交分析结果，材料不足时可提出澄清问题。在较长的工具调用历史中，旧页的正文会从发给模型的请求中移除，原始快照和读取轨迹可供追查。普通附件以及云端上传仍适用各自的大小限制。

### 本地材料预检

本地创建任务和追加材料时，`input` 和 `artifact` 每个文件最多 20 MiB（20,971,520 字节），无需配置。其他附件、单独输入的 `input_text` 和脚本输出仍各限 4 MiB。每批附件合计最多 32 MiB、1,000 项，context 另计。

预检可沿用创建请求的 `episode_uuids` 和 `verify_json_as`，来源 ID 不计入附件大小。同一批不能重复声明同一输出路径。预检只读取文件元数据，提交时才在流式复制后的快照上解析参考 JSON。

调用 `client.preflight_materials({"context_path": context_path, "files": files})` 可在提交前获取 `attachment_count`、`attachment_bytes`、`context_bytes` 和 `issues`。预检只读取文件元数据。更新 Recipe 时把已解析的基础版本以 `recipe` 角色放入预检清单一次。单独的 `input_text` 作为同名字段传入，按 UTF-8 字节计量。

文件索引从 0 开始，有 context 时其索引为 0。数量超限或文件不可用会抛出 `MaterialError`。提交时重新检查，大小超限也会抛出该异常。可读取 `exc.issues` 显示具体限制。云端按编码后的 JSON 检查 10 MiB 上限，HTTP 422 返回的材料详情也会附在异常的 `issues` 字段上。

### Recipe 文件格式

Recipe Markdown 使用 UTF-8，开头的 YAML 包含非空字符串 `name` 和 `description`，由两行 `---` 包围。模型生成的正文必须是非空 Markdown。`selected_version.content` 将正文放在 `instructions` 字段。示例文件如下。

```markdown
---
name: "order-export"
description: "按用户要求将订单数据导出为 CSV。"
---

## 步骤

按指定列顺序生成 CSV。
```

### 任务卡片和重新开始

首次 `execution_create()` 返回的 `id` 是稳定的 `task_id`。`task_list()` 按任务返回当前的 `execution_id`、状态、阶段、进度、`test_status` 和待答问题数。用 `task_get(task_id)` 读取 `execution_ids`、`pending_questions` 和 `clarification_history`。历史执行状态可凭各自的 ID 通过 `execution_get()` 查看。续跑时历史问题及已提交的答案仍可查看，只有当前有效的问题可以回答。提交答案仍调用 `execution_clarification_answer()`，使用当前执行 ID、问题 ID 和修订号。

主动重新开始时，TS 调用 `task_restart(taskId, { idempotency_key, evidence })`，Python 调用 `task_restart(task_id, idempotency_key=..., evidence=...)`。可以省略新证据。SDK 创建下一条 Execution，继承材料和已提交的答案，从分析开始。重试同一次重启请求时沿用幂等键。最终产物已经确认的任务保留历史结果，后续更新 Recipe 通过 `execution_create()` 创建新任务。

`task_get()` 顶层返回 `task_id`、`recipe_id`、`recipe_version_id` 和 `recipe_zip_path`。任务关联 Recipe 后即可读到 `recipe_id`。澄清完成并冻结最终 ZIP 后，`recipe_version_id` 与绝对路径 `recipe_zip_path` 才有值，此前二者均为 `null`。产物就绪时，`artifact` 也包含同一对 ID 和 ZIP 路径。上传成功后用云端正式 ID。历史任务的本地 ZIP 已清理时，仍可通过回执读取正式 ID，路径为 `null`，可用云端 `recipe_download()` 获取该版本的签名下载 URL。

### 发布 Recipe ZIP

在本地模式下，传入要发布的 `task_id`。SDK 查找该任务已激活的最终版本和冻结 ZIP，再上传。可先用 `task_get(task_id)` 读取 `recipe_zip_path` 判断产物是否就绪。

传入正式的 `recipe_id` 时，SDK 将 ZIP 发布为该云端 Recipe 的新版本，回执返回同一个 `recipe_id` 和新签发的 `recipe_version_id`。若目标已存在于本地，SDK 复用该 Recipe、保存新版本并按 `task_id` 关联本次产物。省略时，SDK 沿用任务已关联的云端 Recipe，或在首次发布时创建 Recipe。任务已关联其他云端 Recipe 时，SDK 返回冲突。

```python
receipt = client.recipes_upsert(task_id=task_id, recipe_id=cloud_recipe_id)
```

```ts
const receipt = await client.recipes_upsert({ task_id: taskId, recipe_id: cloudRecipeId });
```

本地 `recipes_upsert()` 按 `config.rsi_base_url`、`region`、`COSENS_RSI_BASE_URL` 的顺序选择 RSI 网关。发起上传请求时，认证和账号信息取自初始化 `RSIClient` 时传入的 `config.headers`，其中可包含 `X-Virtual-User-Id`。SDK 生成 multipart 请求头，使用传入的 `idempotency_key` 或自动生成幂等键。重试待完成的上传时，需配置原 RSI 网关。已完成的上传可离线读取原回执。

上传成功后，SDK 按回执更新任务行的 `recipe_id` 和 `recipe_version_id`。`recipes.id` 始终是任务 ID。未同步的本地任务发布到已存在的云端 Recipe 时，发布结果关联到本次任务，原 Execution 的生成和测试历史可继续追溯。后续用 `execution_create()` 更新同一 Recipe 时可传正式 `recipe_id`。

网络中断后用同一个 `task_id` 重试。SDK 使用之前保存的 ZIP 和幂等键。为同一个 Recipe 上传另一版本时，先完成当前待确认的上传。若同一 Recipe 的 Execution 正在排队或运行，等该执行结束后再同步。

在云端模式下，直接把 ZIP 路径传给 `recipes_upsert()`。传入已有的正式 `recipe_id` 时发布新版本，省略时创建 Recipe。

服务为上传分配下一个版本号。本地 Task 发布时会同步已采用的 Rubrics，包括标准和通过阈值，并保留本地关联。证据定位信息仅留在本地。云端 ZIP 上传可以显式传入同样的 Rubrics 内容。

### Recipe 详情返回结构

本地 `recipe_get()` 返回 `id`、`name`、`created_at`、`updated_at`、`archived_at`、`storage_path`、`latest_version_id`、`active_version_id`、`latest_qualified_version_id`、`selected_version`。已同步的 Recipe 和版本在 `id` 和 `selected_version.id` 返回云端正式 ID。

`storage_path` 在入队时分配，值为相对于 `RSIClient.data_dir` 的固定目录。SDK 保存候选版本时创建目录和 Markdown 文件。用 `selected_version.id` 拼出具体版本文件 `<data_dir>/<storage_path>/<version_id>/RECIPE.md`。同步后目录仍由 `storage_path` 指定，原版本文件路径继续可读。SQLite 保存版本正文和状态，Markdown 文件供宿主读取和复用。

```ts
import { join } from 'node:path';

const recipe = await client.recipe_get(recipeId, versionId);
const recipeFile = client.data_dir && recipe.selected_version
  ? join(client.data_dir, recipe.storage_path, recipe.selected_version.id, 'RECIPE.md')
  : null;
```

```python
recipe = client.recipe_get(recipe_id, version=version_id)
version = recipe["selected_version"]
recipe_file = (
    client.data_dir / recipe["storage_path"] / version["id"] / "RECIPE.md"
    if version
    else None
)
```

### Recipe 列表返回结构

`recipe_list()` 直接返回数组。省略 `query` 时返回完整列表。TS 用 `recipe_list({ recipe_ids: [id1, id2] })`，Python 用 `recipe_list(query={"recipe_ids": [id1, id2]})`。传入 `recipe_ids` 后，只返回 ID 匹配的 Recipe，保留列表原有顺序。重复 ID 只返回一行，未知 ID 会跳过，空数组返回 `[]`。

首次学习在入队时就有 Recipe ID。历史上还未绑定 Recipe 的执行可单独显示。每个 Recipe 只显示一行。

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `recipe_id` | 字符串或 `null` | Recipe ID。尚未绑定 Recipe 的历史执行为 `null`。 |
| `execution_ids` | 字符串数组 | 关联的未归档 Execution ID。 |
| `name` | 字符串 | 条目显示名称。 |
| `active_version_id` | 字符串或 `null` | 当前可用版本，可和 `recipe_id` 一起传给 `recipe_get`。 |
| `created_at` | 数字 | 创建时间，Unix 秒。已绑定 Recipe 时取 Recipe 记录，未绑定的历史条目取 Execution 记录。 |
| `updated_at` | 数字 | 更新时间，Unix 秒，取同一条 Recipe 或 Execution 记录。 |

`recipe_get()` 返回 Recipe 对象，其 ID 为 `id`。列表条目通过 `recipe_id` 引用 Recipe。两处的可用版本都叫 `active_version_id`。

首次学习时，`execution_ids` 包含本次 Execution 的 ID。已有 Recipe 没有关联执行时返回 `[]`。未归档的 Execution 按创建时间从新到旧排序，创建时间相同时按 ID 倒序。

`active_version_id` 表示 Recipe 当前可用的版本。默认需要回答所有必要的澄清问题才能激活新版本。待澄清时 `result.provisional` 为 `true`。任务进度和澄清状态通过 `task_list()` 或 `task_get()` 读取。手动归档可用版本后，条目仍在列表，可用版本 ID 变为 `null`。恢复时可用 `recipe_get(recipe_id, "latest")`（Python 用 `version="latest"`）读取 `latest_qualified_version_id`，再调用 `recipe_version_set_archived`。

上一个可用版本保留到编号更高的版本激活。候选未通过或无法验证时，保留现有版本。显式复测仍按 Rubric 判断是否可以发布。切换和旧版归档在同一个事务完成。旧版可按 ID 读取，`selected_version.archived` 表示所查版本的归档状态。恢复仅支持最近发布的版本。手动归档只作用于指定版本。

用 `rubrics_get(recipe_id, recipe_version_id=version_id)` 读取指定版本关联的评分标准。云端通过 `GET /api/rsi/recipes/{recipe_id}/versions/{recipe_version_id}/rubrics` 查询。导入的 ZIP 版本若没有评分标准关联，查询返回 `not_found`。

### 按 ID 查询 Execution

TS 用 `execution_list({ execution_ids: [id1, id2] })`，Python 用 `execution_list(query={"execution_ids": [id1, id2]})`。省略 `query` 时返回全部未归档执行。按 ID 查询时也可读取匹配的已归档执行。结果按创建时间从旧到新排列，重复 ID 只返回一条，未知 ID 会跳过，空数组返回 `[]`。

### Execution 返回结构

`execution_create`、`execution_get`、`execution_list` 的条目以及追加证据、取消接口使用相同的 Execution 字段。

| 字段 | 含义 |
| --- | --- |
| `id`, `name`, `created_at`, `updated_at` | ID、显示名称和 Unix 秒时间戳。 |
| `base_execution_id` | 澄清等流程自动续接的父 Execution ID。通过 `execution_create` 直接创建时为 `null`。 |
| `status`, `stage`, `progress_percent`, `input_revision` | 执行状态、阶段、进度和输入版本。状态为 `queued`、`running`、`completed`、`failed` 或 `cancelled`。 |
| `evidence[]` | 每条包含 `path`、`role`、`locator`、`sha256` 和 `size`（字节）。 |
| `questions[]`, `answers` | 问题和按 `问题ID:问题版本` 键控的答案。最后一道答案触发子执行时，该答案带 `continuation_execution_id`。 |
| `recipe_id` | `execution_create` 返回的关联 Recipe ID。尚未绑定 Recipe 的历史执行可能为 `null`。 |
| `recipe_version_id`, `rubrics_version_id` | 候选版本和实际采用的评分标准版本，相应阶段完成前为 `null`。 |
| `test_results[]` | 所有测试轮次的记录，可按 `input_revision` 选择本轮评分。 |
| `result` | 流程结束后包含 `test_status`、`provisional` 和 `published`。学习任务还返回 `learning_decision`。新生成的本地 Recipe 还返回 `score`，无法评分时为 `null`。`published` 表示完成时的发布结果，当前可用版本以 `recipe_list()` 为准。未完成时整项为 `null`。 |
| `error` | 失败信息，含 `code`、`type`、`stage`，有上游状态时含 `upstream_status`。无错误时为 `null`。 |

新版首次打开数据目录时，会在同一事务中将旧业务记录迁到 `executions`、`recipes`，删除废弃字段和通用的 `objects` 表。升级前先停止旧版本 Worker。升级后使用同一版本的 SDK 读取和写入该数据目录。查看生成状态时，从 Execution 顶层读取 `stage` 和当前输入对应的候选 `recipe_version_id`。如果追加过证据，可按版本查 Recipe，并核对 `selected_version.provenance` 中的 `execution_id` 和 `input_revision`。用 `result.published` 展示最终的发布结果。

### Execution 进度

`execution_get` 和 `execution_list` 返回整数 `progress_percent`（0–100）。排队为 0%，分析为 10%，首轮生成、测试和评分为 25%、40%、55%。进度表示工作阶段，最终结果保存后为 100%。测试结果见 `result.test_status`。

执行失败或取消时保留已记录的进度。Worker 恢复同一输入版本时，进度保持单调。追加证据或安排重测使 `input_revision` 递增时，新一轮进度随该输入版本重新计算。界面可在存在待回答的澄清问题时优先显示「待澄清」。

### Execution 证据和测试

- 本地 SDK 在创建 Execution 时复制文件快照。详情的 `evidence[]` 返回文件列表，包含角色、哈希和定位符。旧记录沿用原快照读取。
- 宿主在取得用户交付确认后调用接口。SDK 使用 `idempotency_key` 记录本次提交。
- SDK 自动用 Recipe 重跑当前任务。创建时标为 `input` 的文件同时用于学习和测试。测试在独立工作区生成新产物，再按 Rubric 评分。上下文、历史参考、确认产物、反馈和 `recipe` 文件只用于学习。该得分衡量当前任务能否复现。
- 当任务输入来自聊天时，宿主在创建 Execution 时提交重放所需的用户原文，保留数据、顺序和指定的输出文件名。Python 和 TypeScript 都可传 `evidence.input_text`，SDK 将它保存为独立的 UTF-8 `input` 快照。也可由宿主把原文保存成文件，以 `role: 'input'` 提交。完整聊天仍通过 `context_path` 提交。
- `idempotency_key` 是本次提交的稳定非空字符串。同一操作重试保留原键和输入。旧接口已经提交的执行可按 ID 查询或恢复，使用旧提交的幂等键提交新格式会报冲突。
- Worker 自动提炼并锁定 Recipe 名称、生成 Rubrics、保存候选及测试结果。新生成的 Recipe 回放一次。测试理由、澄清问题及选项使用当前任务的主要语言。
- 如果宿主显式调用 `recipe_test` 改测另一个 Recipe，Execution 会切换到指定的测试目标。原先为这一条执行预建、尚无任何版本的 Recipe 会归档。

### 回放中运行脚本

是否运行脚本由引擎类决定，不是配置项。本地使用的 `Engine` 运行脚本；与其他账号共用主机的服务端引擎声明 `runs_replay_scripts = False`，回放时不提供 `run_python`、`run_typescript` 和 `input_path`，只能靠执行代码判断的评分项记为无法验证。目前只有 Python SDK 有这个区分。

两版 SDK 的本地回放默认提供 `run_python` 和 `run_typescript`，由 LangGraph 按任务选用。工具优先复用当前 Worker 的解释器或 PATH 中兼容的解释器。缺失时，SDK 下载并校验固定版本的 CPython 或 Node.js，安装到 `data_dir/runtimes` 供后续回放复用。

测试模型可用 `write_output` 将脚本写到 `scripts/`，再以 `{ path, args }` 调用对应工具。`path` 是脚本相对路径，`args` 是参数数组，省略时为 `[]`。脚本在本次回放的临时工作目录运行，通过证据目录中的 `input_path` 读取输入副本。脚本以 RSI 进程的账号运行，文件和网络访问受该账号权限约束。工具记录实际退出码、标准输出和标准错误，成功执行后收集通过检查的产物。

评审依据 Rubric 的具体要求、测试轨迹和实际产物评分。可选工具不可用或调用失败时，回放可以改用其他符合要求的方法。任务明确要求实际执行时，评审根据执行证据和产生的结果判断该项是否通过。

### 更新和澄清参数

- `execution_append_evidence` 接收新增的 `files`，上下文有变化时再传 `context_path`。与最近一次上下文相同的 `context_path` 不会重复保存；只含相同上下文、没有新文件的追加不产生变化。新证据递增输入版本并触发重新分析，测试继续使用创建时的输入范围。重试相同证据批次会复用原快照。
- `question_id` 和 `question_revision` 来自 `execution_get().questions`。`answer` 为同一道题选中的选项 ID 数组或非空文本。多道题逐题提交到原 Execution。只要还有待回答的问题，SDK 就只保存答案，返回 `continuation_execution_id: null`。
- 最后一道题回答后，SDK 创建一个继承全部答案的子 Execution，并返回 `continuation_execution_id`。原执行尚在排队或运行时，会停止并标记为 `cancelled`。原执行已经完成时，保留已有测试结果。重试最后一道相同答案将复用同一个子 Execution。
- 宿主从返回的子 Execution ID 跟踪重新分析、生成和测试。子执行后续再次提出澄清问题时，按同样流程回答。
- 同一账号更换模型 Key 后，用相同的 `config.credential_scope`、原任务的 `model_id` 和 `base_url`、新的 `api_key` 创建 Client。最后一道答案通过归属校验后，SDK 用新的凭证自动启动同一 Recipe 的子 Execution。使用 `auto_start: true` 时，回答一次即可续跑。

## 本地 SQLite 存储

| 表 | 内容 |
| --- | --- |
| `executions` | **业务主表。** 记录状态、阶段、进度、续接关系及关联版本。`created_at` 用于排队，`owner`、`lease_until`、`fence` 用于 Worker 认领、续租和接管。澄清、评分和错误等明细存于 `details`。 |
| `recipes` | **每个任务一行。** `id` 是根 Execution 的 ID，也是任务主键。`recipe_id` 可由多个任务共享。任务最终通过验证后，写入 `recipe_version_id` 和相对 `data_dir` 的 `recipe_zip_path`。 |
| `rubrics_versions` | 保存评分标准的各版本和元数据。 |
| `evidence_snapshots` | 保存 Execution 的上下文与文件快照元数据。 |
| `slots` | 协调同一数据目录内的 Worker 和模型调用并发。 |
| `idempotency` | 保存幂等请求、上传回执、ID 别名，以及恢复候选版本和复用云端基准所需的 Recipe 数据。 |

TS 和 Python 使用相同的表结构。查询时，`latest_version_id` 取版本号最大的一条，`active_version_id` 取唯一可用版本，`latest_qualified_version_id` 取可用及已归档版本中编号最大的一条。`recipe_list()` 行里的 `active_version_id` 与 `recipe_get()` 的同名字段取值相同。

新版本发布后，较早版本在同一事务中归档。手动归档当前可用版本后，可用版本 ID 为空。只允许恢复最近发布的版本。

初始化将旧库升级到 SQLite schema v10。迁移按根 Execution 补齐任务行，保留旧 ID 别名、上传回执和原产物路径。v8 已同步的记录从回执恢复正式 ID。v6 及更早的版本在原路径导出新格式的 `RECIPE.md`。升级前先停止使用同一数据库的旧版 Worker。

## 运行管理

| 方法 | 必填参数 | 选填参数 | 用途 |
| --- | --- | --- | --- |
| `recover` | 无。传 `retry_key` 时必填 `recipe_id`。 | `recipe_id`（SDK Recipe ID）、`previous_headers`（任务上次绑定的请求头）、`retry_key`（非空字符串，仅本地，与 `previous_headers` 互斥）。 | 返回 `started`。安排后台 Worker 等待执行时可返回 `scheduled: true`。带 `retry_key` 时还返回受理的 `recipe_id` 和 `execution_id`。云端由服务端自行恢复，默认调用返回 `{ started: 0 }`。 |
| `close` | 无 | 无 | TS 本地释放 SQLite 连接，TS 云端直接返回。Python 云端释放 HTTPX 连接。 |

TS 的 RSI 业务接口及 `recover()` 用 `await`，`close()` 同步调用。Python RSI 方法同步调用。

TS 用 `await client.recover({ recipe_id: recipeId })`，Python 用 `client.recover(recipe_id=recipe_id)`。指定 SDK Recipe ID 时只接手该 Recipe。省略 ID 时恢复同一账号可接手的全部 Execution，包括排队中的任务、租约到期的任务，以及更换凭证后可以重试的 HTTP 401 或 403 失败任务。继续使用原 Execution ID 和已有断点。没有匹配任务时返回 `{ started: 0 }`。

以前创建的任务如果没有 `credential_scope`，可用与创建时匹配的模型配置恢复。如果旧凭证与当前模型 Key 生成的 Bearer 请求头不同，首次续跑可在 `recover()` 传入 `previous_headers` 以匹配原绑定。模型调用使用当前 Client 的 `api_key`。若新 Client 也配置了 `credential_scope`，恢复成功后更换模型 Key 时可沿用该标识。

### 失败任务的显式重试

任务卡片上的「重试」调用 `recover`，同时传入 `recipe_id` 和 `retry_key`。SDK 找到该 Recipe 最近的 Execution，接受状态为 `failed`、错误码为 `timeout` 的模型调用超时。旧版本仍可用时，也可以重试这条最近失败的 Execution。若错误码为 `memory_request_failed` 且反馈仍待确认，只有输入修订号与当前激活版本均匹配才可重试。SDK 按原事件 ID 重送已保存的批次，跳过模型调用和发布。

重试保留 Recipe ID、Execution ID、材料快照、已保存的候选版本和 LangGraph 断点。新 Client 使用原 `model_id` 和 `base_url`、同一 `config.credential_scope` 和当前有效的 `api_key`。旧任务没有 `credential_scope` 时，重试匹配原凭证绑定。调用 `recover` 会调度 Worker，即使 Client 设置了 `auto_start: false`。

```ts
const retry = await client.recover({ recipe_id: recipeId, retry_key: retryRequestId });
const execution = await client.execution_get(retry.execution_id);
```

```python
retry = client.recover(recipe_id=recipe_id, retry_key=retry_request_id)
execution = client.execution_get(retry["execution_id"])
```

每次重试使用一个稳定的 `retry_key`。响应丢失时沿用原键，SDK 返回同一对 ID，并在必要时补派发同一次重试。后台 Worker 已安排时返回 `scheduled: true`。宿主继续用原 Execution ID 查询进度和结果。重跑再次超时后，用户可用新键发起下一次重试。

## Memory 服务接口

宿主 Agent 直接调用 Memory 原子函数。调用时读取环境变量 `COSENS_API_KEY`，通过 US 算法网关 `https://rsi.cosens.ai/api` 发送请求，认证头为 `Authorization: Bearer <COSENS_API_KEY>` 和 `X-Auth-Type: api_key`。

| TS 方法 | Python 方法 | 必填参数（TS / Python） | 选填参数和默认值（TS / Python） | 服务接口 |
| --- | --- | --- | --- | --- |
| `memoryRecall` | `memory_recall` | `query`（字符串） | `tokenBudget` / `token_budget`（整数，默认 1000，范围 1–8000） | `POST /memory/recall` |
| `memoryExperienceSearch` | `memory_experience_search` | `query` | `limit`（默认 10，范围 1–50） | `POST /memory/experiences/search` |
| `memoryExperienceUpsert` | `memory_experience_upsert` | `experienceId` / `experience_id`、`situation`、`action` | `result`、`pattern`（包含事件 ID 和预期版本） | `POST /memory/experiences/upsert` |
| `memoryExperienceBatch` | `memory_experience_batch` | `items`（1–6 条带模式事件的经验） | `validateOnly` / `validate_only`（默认关闭，开启只预检） | `POST /memory/experiences/batch` |
| `memoryIngest` | `memory_ingest` | `content`（字符串）、`requestKey` / `request_key`（1–256 字符） | `sourceKind` / `source_kind`（默认 `"decision"`）、`durable`（布尔值，默认 `true`）、`sourceId` / `source_id`（非空字符串）、`expectedRevision` / `expected_revision`（非负整数） | `POST /memory/ingest` |
| `uploadFile` | `upload_file` | `path`（本地文件路径） | `filename`、`mimeType` / `mime_type`、`unpack`（默认 `false`） | `POST https://api.cosens.ai/api/v1/files` |
| `documentUpload` | `document_upload` | `fileIds` / `file_ids`（文件 ID 数组） | `threadId` / `thread_id`、`source`、`scope`（`personal` 默认、`company`、`team:<team_id>`）、`mode`（`auto` 默认、`event`、`semantic`、`graph`）、`distill`（`auto` 默认、`true`、`false`；`true` 不能与 `mode=event` 同用）、`summary`、`background`、`createdAt` / `created_at`（带时区的 ISO 8601）、`waitSeconds` / `wait_seconds`（0–3600，默认 0；经网关请用 0 或较短的值，见下文） | `POST /memory/document/upload` |
| `getDocumentBatch` | `get_document_batch` | `batchId` / `batch_id`（上传返回的批次 ID） | 无 | `GET /memory/document/batches/{batch_id}` |
| `getMemoryItems` | `get_memory_items` | 无 | `limit`（整数，默认 200，范围 1–500） | `GET /memory/items` |
| `getMemoryJob` | `get_memory_job` | `jobId` / `job_id`（任务 ID） | 无 | `GET /memory/jobs/{job_id}` |
| `getMemoryExperience` | `get_memory_experience` | `experienceId` / `experience_id`（经验 ID） | `revision`（版本号） | `GET /memory/experiences/{experience_id}` |
| `getMemory` | `get_memory` | 无 | 无 | `GET /memory` |

`memoryRecall` / `memory_recall` 返回服务响应，其中 `items` 保留原始记忆。有匹配且剩余预算足够时，`experiences` 单独返回已验证的经验模式，可含来源、实体和 Recipe 版本引用。写入重试使用相同的 `requestKey` / `request_key`。HTTP 错误通过 `MemoryError` 暴露状态码，以及服务返回的错误码、请求 ID 和结构化的 `details`。

文档上传分两步。先用 `uploadFile` / `upload_file` 把文件存入 CoSens 文件服务（单个文件上限 100 MiB），再把返回的 `file_id` 交给 `documentUpload` / `document_upload`。上传 zip 时传 `unpack`，返回 `files`（每个解包文件一个 `file_id`）和 `skipped`；未解包的 zip 不能作为文档。两步使用同一个 API Key 和 Virtual User。文件服务默认地址是 `https://api.cosens.ai`；在 `uploadFile` / `upload_file` 上，`baseUrl` / `base_url` 指文件服务地址。`documentUpload` / `document_upload` 返回 `batch_id`、逐文件的 `files` 和被拒的 `rejected`。全部文件被拒时抛出 `MemoryError`，`details.rejected` / `details["rejected"]` 列出每个文件的 `error`（`code`、`message`、`retryable`）。

受理不等于处理完成：`files` 里的条目可能是 `status="failed"`，只有 `recall_ready` 为 `true` 才确认可检索。`wait_seconds` 的服务端上限是 3600，但网关按自己的时限结束请求（默认网关最长 60 秒，含受理文件的时间），被结束的请求拿不到响应和 `batch_id`，而文件可能已经受理。经网关请用 0，确需等待时只设较短的值。结果用返回的 `batch_id` 查询：`getDocumentBatch` / `get_document_batch` 返回批次 `status` 和逐文件状态。请求被结束而拿不到响应时，用同一个 API Key 和 Virtual User 重新提交原请求：`file_ids`、`scope`、`mode`、`distill` 等参数保持不变，只把 `wait_seconds` 改为 0；目标范围和处理参数相同、内容完全相同的文件复用已有文档。

```ts
import { uploadFile, documentUpload, getDocumentBatch } from 'cosens/memory';

const { file_id } = await uploadFile({ path: './report.pdf' });
const batch = await documentUpload({ fileIds: [file_id] });
const status = await getDocumentBatch(batch.batch_id);
```

```python
from cosens.memory import upload_file, document_upload, get_document_batch

stored = await upload_file(path="./report.pdf")
batch = await document_upload(file_ids=[stored["file_id"]])
status = await get_document_batch(batch["batch_id"])
```

```ts
import { memoryRecall } from 'cosens/memory';

const { items } = await memoryRecall({ query: taskIntent });
```

```python
from cosens.memory import memory_recall

recalled = await memory_recall(query=task_intent)
items = recalled["items"]
```
