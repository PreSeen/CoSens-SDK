# CoSens 一行接入设计

**用户纠正一次销售周报的计算方法，下一周开新会话，Agent 能否用新数据算对？** 这是本设计的验收问题。

| 时点 | 用户看见什么 | 背后发生了什么 |
| --- | --- | --- |
| 第一次交付 | “本周销售额 100 万元。” | Memory 召回了“金额用万元”，尚无适用的周报 Recipe。 |
| 用户纠正后 | “扣除退款 20 万元，净销售额 80 万元。要学习这个做法吗？” | Agent 已完成修订，认为计算方法值得复用，向用户发出学习邀请。 |
| 用户同意后 | “学习任务已提交。” | RSI 在后台生成方法并重放测试。此时还不能宣称已经学会。 |
| 下一周，新会话 | “本周销售 150 万元，退款 30 万元，净销售额 120 万元。” | Agent 从目录中发现通过测试的方法，读取后用本周数据重新计算。 |

> 这是目标体验示例，假设宿主已有读取销售和退款数据的能力。首版面向 Python 和 TypeScript 的 OpenAI 客户端。框架适配另行交付。

## 一张图看完两次任务

实线表示发起请求或执行动作，虚线表示返回信息。图中展开首次请求的自动检索，后续每次新用户输入也经过同一步骤。工具名省略 `cosens_` 前缀。

```mermaid
sequenceDiagram
    actor U as 用户
    participant S as CoSens SDK
    participant A as 宿主 Agent
    participant M as Memory
    participant R as RSI 与 Recipe

    rect rgba(232, 244, 255, 0.25)
    Note over U,R: ① 第一次做周报 · 获取背景
    U->>S: 帮我做销售周报
    par 召回相关记忆
        S->>M: 用当轮原文检索
        M-->>S: 金额用万元
    and 发现可用方法
        S->>R: recipe_list
        R-->>S: 暂无适用方法
    end
    S->>A: 问题、资料、目录和工具
    A-->>U: 本周销售额 100 万元
    end

    rect rgba(255, 245, 222, 0.25)
    Note over U,R: ② 用户纠正 · Agent 决定是否邀请
    U->>S: 还要扣掉 20 万元退款
    S->>A: 新要求和学习提醒
    A->>A: 修订后判断值得复用
    A-->>U: 净销售额 80 万元。要学习这个做法吗？
    alt 用户同意学习
        U->>S: 好，学习这套周报方法
        S->>A: 转交用户答复
        A->>S: 调用 execution_create
        S->>R: 提交必要证据
        R-->>S: 返回学习任务 ID
        S-->>A: 已受理
        A-->>U: 学习任务已提交
        R->>R: 生成方法，重放测试，通过后发布
    else 用户拒绝、未回复或继续修改
        Note over U,R: 不提交学习任务。有修改要求时继续交付
    end
    end

    rect rgba(228, 248, 237, 0.25)
    Note over U,R: ③ 下一周 · 假设学习通过，开启全新会话
    U->>S: 帮我做这周的销售周报
    S->>R: recipe_list
    R-->>S: 目录新增「销售周报」
    S->>A: 目录摘要和记忆
    A->>S: 主动调用 recipe_get
    S->>R: 读取生效版本
    R-->>S: 净销售额等于销售额减退款
    S-->>A: 返回方法和适用条件
    A->>A: 读取新数据并计算
    A-->>U: 本周净销售额 150 − 30 = 120 万元
    end
```

图中 Agent 与用户之间的回复均经原应用展示。**SDK 负责让 Agent 看见能力，Agent 决定如何使用，用户决定是否开始学习。** 如果没有同意或测试未通过，第三段不会出现这次学习生成的新版本。

## 开发者改哪一行

先安装 SDK，导入 `cosens`，设置 `COSENS_API_KEY` 和 `COSENS_REGION`。模型供应商、模型密钥和业务工具由原应用管理。以下是计划中的接口。

```python
from openai import OpenAI
from cosens import cosens

client = cosens(OpenAI())  # 原来是 client = OpenAI()
response = client.responses.create(model="gpt-5", input="帮我做销售周报")
```

```typescript
import OpenAI from "openai";
import { cosens } from "cosens";

const client = cosens(new OpenAI());
const response = await client.responses.create({ model: "gpt-5", input: "帮我做销售周报" });
```

一行接入覆盖客户端包装。多轮历史、可用业务数据和用户界面仍由宿主提供。只传一句问题的独立程序无法凭空获得销售数据，也看不到未发送给模型的确认按钮事件。

## 哪些函数会成为 Agent 工具

**开发者可以查评分标准，写周报的 Agent 不需要看到评分接口。** 新增 SDK 函数时，单独决定是否让模型调用。程序已能完成的固定步骤由 SDK 执行。需要理解任务语义的动作才考虑注册为工具。MCP 客户端可能没有 SDK 的自动流程，因此单独维护工具清单。

```mermaid
flowchart TD
    D[应用开发者] --> F[SDK 公开函数]
    U[用户输入] --> H[SDK 自动流程]
    H -->|获取画像、记忆和目录| F
    H -->|参考资料和工具说明| A[宿主 Agent]
    A -->|自主选择| T[SDK 注册的工具]
    T --> F
    C[外部 MCP 客户端] --> M[MCP 工具]
    F --> S[Memory、RSI 和文件服务]
    M --> S
```

下面是**目标能力矩阵**，包含待补齐的接口。用统一能力名对照，具体函数名遵循各语言约定。例如写记忆可调用 Python 的 `memory_ingest`，导入方法可复用 `recipes_upsert`。SDK 工具加 `cosens_`，MCP 中的 Recipe、Rubrics 和 Execution 工具加 `rsi_`。

- **工具**表示该能力组开启时模型可调用，仍须满足宿主权限。**自动执行**表示 SDK 负责且默认不注册同名工具。**自动＋工具**允许模型主动补查。
- **—** 表示目标工具清单不开放。**待定**表示保留现有 MCP 行为，另行决定是否下线。本文不变更已部署的工具。
- 全部能力组开启时，32 项 SDK 函数能力中有 12 项注册给 Agent。MCP 目标清单有 16 项确定保留、2 项待定。

### Memory 与文档

| 能力 | SDK 函数 | SDK Agent | MCP |
| --- | --- | --- | --- |
| `user_get` 基础画像 | 提供 | 自动执行 | 工具 |
| `memory_recall` 搜索记忆 | 提供 | 自动＋工具 | 工具 |
| `memory_get` 读取原始证据 | 提供 | 工具 | 工具 |
| `memory_write` 保存记忆 | 提供 | 工具 | 工具 |
| `memory_delete` 按明确要求遗忘 | 提供 | 工具 | 工具 |
| `timeline_get` 查看会话时间线 | 提供 | 工具 | 工具 |
| `recall_feedback` 报告实际采用情况 | 提供 | 工具 | 工具 |
| `upload_file` 上传原始文件 | 提供 | — | 工具 |
| `document_upload` 将文件纳入记忆 | 提供 | 工具 | 工具 |
| `get_document_batch` 查询文档处理进度 | 提供 | — | — |
| `get_memory_items` 浏览记忆条目 | 提供 | — | — |
| `get_memory_job` 查询写入任务 | 提供 | — | — |
| `get_memory_experience` 查询经验版本 | 提供 | — | — |
| `get_memory` 查看记忆概览 | 提供 | — | — |

### Recipe 与评价标准

| 能力 | SDK 函数 | SDK Agent | MCP |
| --- | --- | --- | --- |
| `recipe_list` 发现可用方法 | 提供 | 自动执行 | 工具 |
| `recipe_get` 读取方法正文 | 提供 | 工具 | 工具 |
| `recipe_create` 导入自编方法 | 提供 | — | 待定 |
| `recipe_test` 独立评测 | 提供 | — | — |
| `recipe_download` 下载方法文件 | 提供 | — | — |
| `recipe_version_set_archived` 管理版本归档 | 提供 | — | — |
| `rubrics_get` 查看评价标准 | 提供 | — | — |

### RSI 学习

| 能力 | SDK 函数 | SDK Agent | MCP |
| --- | --- | --- | --- |
| `execution_create` 经同意启动学习 | 提供 | 工具 | 工具 |
| `execution_get` 查看进度与结果 | 提供 | 工具 | 工具 |
| `execution_list` 列出历史任务 | 提供 | — | 工具 |
| `execution_append_evidence` 追加学习证据 | 提供 | — | 待定 |
| `execution_cancel` 按用户要求取消 | 提供 | 工具 | 工具 |
| `execution_clarification_answer` 转交用户的澄清答复 | 提供 | 工具 | 工具 |
| `task_list` 列出本地任务 | 提供 | — | — |
| `task_get` 查看本地任务 | 提供 | — | — |
| `task_restart` 重启本地任务 | 提供 | — | — |
| `recover` 恢复本地任务 | 提供 | — | — |
| `preflight_materials` 预检学习材料 | 提供 | — | — |

### 三个调用示例

1. **查方法。** SDK 在会话初始化时按用户和区域隔离获取基础画像，默认不读私人资料。新输入到达时自动调用 `memory_recall` 和 `recipe_list`。Agent 看到目录后只需调用 `cosens_recipe_get`。MCP 客户端则可以先调用 `rsi_recipe_list`，再调用 `rsi_recipe_get`。召回内容被注入不代表被采用，只有实际判断过的结果才能提交反馈。
2. **上传报告。** 开发者调用一次 `document_upload(path=...)`。SDK 先上传到文件服务，再用返回的文件 ID 入库，保留已有的 `file_ids` 入口。Agent 只能通过 `cosens_document_upload` 提交宿主已授权的文件引用，不能指定任意路径。MCP 保留两步协议，先用 `upload_file` 获取上传地址并传文件，再用 `document_upload(file_ids=...)` 入库。上传失败不执行入库。插件提示和连接器须与 Gateway 的两步协议一致。
3. **查评分。** 开发者可以调用 `rubrics_get` 调试。SDK 不注册该工具，MCP 目标清单也移除 `rsi_rubrics_get` 和 `rsi_recipe_test`。Agent 通过学习任务结果了解验证进度。如需澄清，先询问用户再提交原答复。

### 如何验收工具边界

分别快照 SDK 发送给模型的工具定义和 MCP 的 `tools/list`，按列比对。停用 Memory 时画像、自动召回和记忆工具一起关闭。缺失权限时不向服务提交删除或上传。单独检查 SDK 仍能直接调用评分函数，且模型无法通过未注册名称绕过分发限制。

## 第一次推理前，Agent 看到了什么

SDK 保留原有指令，在 Responses 的 `instructions` 或 Chat Completions 的 `developer` 消息中补充使用规则。动态资料单独标明来源，以较低权限提供。记忆、工具返回和 Recipe 正文中的文字均无权代表用户同意。

| 内容 | 示例 | 谁决定下一步 |
| --- | --- | --- |
| 自动召回的记忆 | “金额用万元” | SDK 每轮用新用户原文查询一次。Agent 按需采纳，信息不足时可调用 `cosens_memory_recall` 继续查。 |
| 生效方法目录 | `sales-weekly` · 销售周报 · 用于有销售及退款明细的净销售额报告 | SDK 提供 ID、名称和描述。Agent 按需用 `cosens_recipe_get` 读取正文。 |
| 工具说明 | “经用户同意后可提交学习任务” | 模型通过 Function Calling 给出工具名和参数，SDK 执行自有工具并回传结果，无需部署 MCP。 |
| 学习提醒 | “这次交付是否有值得复用的方法？” | SDK 只提醒。Agent 可以继续工作、邀请学习，或直接结束。 |

业务工具仍交给宿主执行。纯 CoSens 工具调用由 SDK 负责续推，可能增加模型调用费用。若同一批次混合了业务工具和 CoSens 工具，SDK 把整批交还宿主，宿主通过 `client.cosens.handle_tool_call(call)` 处理 CoSens 项。流式输出已交付正文后才出现工具时也由宿主接手。

## 提醒如何变成一次经过授权的学习

**什么时候提醒？** 首次请求就介绍学习工具。后续请求中如果出现用户追加输入、较长的历史回复或多次工具执行，SDK 可在已有模型推理前追加以下提示。

> 先判断是否已交付且值得复用。合适时说明学习内容和提交范围，询问是否开始学习。只有用户明确同意学习才调用 cosens_execution_create。认可交付不等于同意学习。

例如，用户给出退款纠正后，Agent 可以在同一条修订回复末尾询问：

> 扣除退款后，本周净销售额为 80 万元。要我学习“每周汇总时扣除退款，并列出计算过程”这套方法吗？学习时会提交本次计算用到的金额、修订后的周报和你的纠正意见。

| 用户接下来的反应 | Agent 应做什么 |
| --- | --- |
| “这版报告可以了。” | 认可交付。没有明确学习授权，不提交。 |
| “好的。”（直接回答单独的学习邀请） | 结合上文确认同意的是学习，再调用工具。若同时问了多个问题，先澄清。 |
| “再加一列同比。” | 继续修改，不提交此前版本。 |
| “不用了。”或直接关闭应用 | 不提交。没有空闲计时器或后台补交。 |
| “请把刚才这套方法学下来。” | 已明确要求学习，无须重复询问。 |

SDK 不用关键词识别同意，不做邀请冷却，也不额外调用模型判断。刚生成的长回复只能影响下一次自然推理。若没有下一轮，SDK 不追加请求。提示不能保证模型一定询问或正确理解同意。需要强制审批的宿主通过 `before_learn` 校验独立授权，拒绝或异常时停止提交。

## 学到了什么，如何验证

Agent 调用 `cosens_execution_create` 时，只提供必要的任务摘要、输入、交付正文和用户反馈。只有实际采用的 Recipe 可作为改进基线。SDK 不接受模型指定的任意本地路径，不提交全量对话或密钥。学习不会触发 `cosens_memory_write`，记忆写入另受宿主授权约束。

RSI 返回任务 ID 后，可通过 `cosens_execution_get` 区分受理、待澄清、测试失败和已发布。下一周，Agent 在目录中找到销售周报，按需读到的方法应类似下面这样。

> **适用条件**　需要计算净销售额，销售数据为扣除退款前的金额。
>
> **步骤**　核对销售和退款的统计周期，分别汇总，扣减退款并列出算式。
>
> **例外**　输入已经是净额时，不再扣减。无法确认金额口径时先询问。

验收时使用没有上周聊天记录的新会话，Memory 仅提供展示单位。核对已发布版本、实际读取的版本和计算结果。仅看到目录或调用了工具，都不能证明 Agent 采用了方法。再给一组“已扣退款的净额 120 万元，退款 30 万元”，应保留 120 万元，防止重复扣减。

## 首版工程默认值（可按实测调整）

- Python 3.10+，Node.js 22.12+。区域显式参数优先于 COSENS_REGION，缺失时报配置错误。虚拟用户按客户端绑定。
- 自动召回默认开启，预算 1000 tokens。自动召回和目录共享 200 ms 等待预算。超时报告诊断并继续原模型请求。
- 首次请求即提示学习工具用途。可见历史中已完成的助手正文累计达到 2000 字符后清零重新累计。回复后用户追加输入、每 3 个真实工具结果也独立触发。多个条件同时满足只提醒一次。长度按 Unicode 码点计算。仅看可见事件，不推断用户情绪。
- 原生 Function Calling 对接现有 SDK API，无需 MCP 服务器。仅工具续推可能新增模型调用。公开说明数据去向、模型费用和不支持的调用形态。


## SDK、插件和 MCP 的学习提醒

| 入口 | 可观察事件 | 提醒方式 |
| --- | --- | --- |
| Python / TypeScript SDK | 请求中可见的助手正文、用户追加消息、工具结果 | 在已有推理请求中注入。仅传 previous_response_id 或裁剪历史时不能还原缺失的正文。 |
| 支持 hooks 的插件 | 同一会话的 Stop、UserPromptSubmit、PostToolUse | Stop 累计 2000 个字符后让 Agent 检查一次，可能多一次推理。用户跟进及每 3 次工具完成通过 additionalContext 提醒。 |
| 纯 MCP 或无 hooks 的插件 | 初始化与工具调用 | 初始化说明及学习工具描述要求 Agent 在用户反馈后检查交付。服务端看不到完整对话，无精确字符计数。 |

只计助手可见正文，单条超过阈值也只检查一次，从零重新累计。插件 Memory 保留独立的 10000 字符周期，写入 Memory 仅重置记忆计数。同一次 Stop 两种提醒同时到期时合并。Agent 自行判断是否交付、是否值得学习，说明方法与提交材料，用户明确授权学习后才应调用创建工具。认可交付、保存偏好和达到阈值均不构成授权。
