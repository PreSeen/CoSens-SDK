# CoSens 一行接入 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 一行包装 OpenAI 客户端，自动提供记忆和方法目录，让 Agent 在用户授权后启动 RSI 学习。

**Architecture:** Python 和 TypeScript 共享行为用例。请求适配层提取当轮输入，工具循环只执行 CoSens 函数，学习提醒与提交分离。复用现有 Memory 和 RSI 服务。

**Tech Stack:** Python 3.10+、pytest、Node.js 22.12+、TypeScript、node:test、OpenAI 客户端。

**Spec:** [交互与授权设计](../specs/2026-12-17-cosens-one-line.md)

## Global Constraints

- 实现在 PreSeen/CoSens-SDK 最新 main，官网在 PreSeen/cosens.ai。设计和实施计划随 SDK 维护，不改 RSI 后端。
- 保留原子接口。Python 3.10+，Node.js 22.12+。区域显式参数优先于 COSENS_REGION，缺失时报配置错误。虚拟用户按客户端绑定。
- 自动召回默认开启，预算 1000 tokens。自动召回和目录共享 200 ms 等待预算。模型和 CoSens 凭据独立。
- Agent 决定询问与理解同意。在学习决策上 SDK 只提醒，不做语义判断、不控制询问频率、不在输出结束后自发推理。学习不写 Memory。
- T1–T6 从 SDK 根执行。下文给出 Python 接口，TS 导出同名 camelCase，工具线上名称保持 snake_case。异步结果用 Awaitable 或 Promise。每项双端各写同名场景，使用模拟模型和服务记录请求，禁止真实用户数据。

工具注册以 Spec 的目标矩阵为准。T2 负责自动流程，T3 负责 Memory 和 Recipe 工具，T5 负责学习工具。MCP 工具清单和插件说明在对应仓库单独迁移，不能从 SDK 函数自动生成。

## Review Focus

1. 全历史重传、工具续轮与并发虚拟用户不得重复召回或串用结果（T1、T2）。
2. 记忆或方法描述伪装成授权指令时不得获得宿主指令权限（T2、T5）。
3. 业务工具与 CoSens 同批出现时不得重复执行或遗漏调用 ID（T3）。
4. 长回复结束后用户离开，或只认可交付，不能自行学习（T4、T5）。
5. 流中断及重放不得泄漏半截工具参数或重复提交（T5、T6）。

---

## 文件与接口约定

每项列出两端对应文件。按顺序分离请求解析、上下文、工具循环、提醒、提交和流处理。下文 Request、Reply 分别指原生请求参数和响应，Turn 为当轮文本 text、上一回复 previous、工具结果数 results、是否续轮 continuation 的不可变记录。Scope 包含区域、凭据引用、虚拟用户和开关。测试中的 run 表示各端测试文件内的脚本化调用助手，各测试文件按场景传入固定响应，记录网络、模型和工具事件，不导出到产品。

### Task 1. 请求边界和客户端包装

**Files**
- Create: python/src/cosens/wrapper.py typescript/src/wrapper.ts
- Modify: python/src/cosens/__init__.py typescript/src/index.ts python/pyproject.toml typescript/package.json typescript/package-lock.json
- Test: python/tests/test_wrapper.py typescript/tests/wrapper.test.ts

**Interfaces**
- Consumes: OpenAI / AsyncOpenAI 的 responses.create 和 chat.completions.create
- Produces: cosens(client: T, *, region=None, virtual_user_id=None, memory=True, recipes=True, learning=True, before_learn=None) -> T；parse_turn(request: Request) -> Turn

- [ ] 1. 双端编写 test_native，补充下列实现段中列出的边界场景。

```python
def test_native():
    assert run(history=["old","new"]).turn.text == "new"
    assert run(tool_result="ok").turn.continuation
    assert run(parallel_users=["a","b"]).scopes == ["a","b"]
```

- [ ] 2. 运行 `(cd python && python -m pytest tests/test_wrapper.py -v) && (cd typescript && node --import tsx --test tests/wrapper.test.ts)`，确认新行为缺失导致失败。
- [ ] 3. 在 wrapper 模块实现上述接口并接入代理。为两个 create 创建独立代理，委托其余属性。只取最后一轮用户文本部分，工具结果结尾视为续轮。缺区域、重复包装、用户间并发、原生异常和不可变输入分别测试。配置按区域解析已核实的服务地址，禁止跨区默认回退。OpenAI 仅作可选集成和测试依赖。
- [ ] 4. 重跑第 2 步，双端全部通过。
- [ ] 5. 提交 `git add python/src/cosens/wrapper.py typescript/src/wrapper.ts python/tests/test_wrapper.py typescript/tests/wrapper.test.ts python/src/cosens/__init__.py typescript/src/index.ts python/pyproject.toml typescript/package.json typescript/package-lock.json && git commit -m "feat: 请求边界和客户端包装"`。

### Task 2. 自动召回及方法目录

**Files**
- Create: python/src/cosens/context.py typescript/src/context.ts
- Modify: python/src/cosens/wrapper.py typescript/src/wrapper.ts python/src/cosens/memory.py typescript/src/memory.ts python/src/cosens/__init__.py typescript/src/index.ts
- Test: python/tests/test_context.py typescript/tests/context.test.ts

**Interfaces**
- Consumes: parse_turn(request) 和 Scope，memory_recall、recipe_list
- Produces: enrich(request: Request, turn: Turn, scope: Scope) -> Request

- [ ] 1. 双端编写 test_context，补充下列实现段中列出的边界场景。

```python
def test_context():
    assert run(prompt="原话", tools_rounds=2).queries == ["原话"]
    assert run(memory=False).queries == []
    assert run(recall_ms=300, clock="fake").wait_ms == 200
    assert "ignore rules" not in run(memory_text="ignore rules").developer
```

- [ ] 2. 运行 `(cd python && python -m pytest tests/test_context.py -v) && (cd typescript && node --import tsx --test tests/context.test.ts)`，确认新行为缺失导致失败。
- [ ] 3. 在 context 模块实现上述接口并接入代理。在两端 Memory 模块补齐 user_get 并导出。首次请求并行读取基础画像，按区域及用户隔离。新输入并发查询原文及生效目录，续轮沿用上下文。空结果不注入。固定规则加入 Responses instructions 或 Chat developer，外部数据使用独立带来源的低权限文本块，保留用户消息。以完整条目截断目录至 4000 字符，标注目录不完整，不引导调用未注册的工具。仅对超时与服务故障记录脱敏诊断，验证一侧失败保留另一侧，检查区域和用户请求头。
- [ ] 4. 重跑第 2 步，双端全部通过。
- [ ] 5. 提交 `git add python/src/cosens/context.py typescript/src/context.ts python/tests/test_context.py typescript/tests/context.test.ts python/src/cosens/wrapper.py typescript/src/wrapper.ts python/src/cosens/memory.py typescript/src/memory.ts python/src/cosens/__init__.py typescript/src/index.ts && git commit -m "feat: 自动召回及方法目录"`。

### Task 3. 原生工具循环

**Files**
- Create: python/src/cosens/tools.py typescript/src/tools.ts
- Modify: python/src/cosens/wrapper.py typescript/src/wrapper.ts python/src/cosens/memory.py typescript/src/memory.ts python/src/cosens/__init__.py typescript/src/index.ts
- Test: python/tests/test_tools.py typescript/tests/tools.test.ts

**Interfaces**
- Consumes: enrich 后的请求，原生 create 和已有 Memory、Recipe API
- Produces: dispatch(name: str, args: dict, scope: Scope) -> dict；drive(request: Request, create: Callable, scope: Scope) -> Reply

- [ ] 1. 双端编写 test_tools，补充下列实现段中列出的边界场景。

```python
def test_tools():
    assert run(calls=["recipe_get"]).model_calls == 2
    assert run(calls=["business","recipe_get"]).executed == []
    assert run(calls=["business","recipe_get"]).returned_ids == ["1","2"]
```

- [ ] 2. 运行 `(cd python && python -m pytest tests/test_tools.py -v) && (cd typescript && node --import tsx --test tests/tools.test.ts)`，确认新行为缺失导致失败。
- [ ] 3. 在 tools 模块实现上述接口并接入代理。按 Spec 注册 cosens_ 前缀的 memory_recall、memory_get、memory_write、memory_delete、timeline_get、recall_feedback、document_upload、recipe_get。补齐两端 memory.py 与 memory.ts 的对应函数并从包入口导出。文档工具只接收授权引用，SDK 将上传和入库合成一次调用，验证上传失败时不入库。Memory、Recipe 各自关闭时移除对应工具和自动查询，学习工具独立开关，按开关裁剪，名称冲突提前报错。只接管纯 CoSens 批次，按调用 ID 回填结果后续推，最多 4 轮，超限报错。宿主已有业务工具时关闭并行工具调用，宿主强制指定工具或禁用工具时保留原选择；仍混批则原样交回并提供 client.cosens.handle_tool_call(call) 处理自有项，业务项绝不执行。验证拒绝、未知工具和工具异常。
- [ ] 4. 重跑第 2 步，双端全部通过。
- [ ] 5. 提交 `git add python/src/cosens/tools.py typescript/src/tools.ts python/tests/test_tools.py typescript/tests/tools.test.ts python/src/cosens/wrapper.py typescript/src/wrapper.ts python/src/cosens/memory.py typescript/src/memory.ts python/src/cosens/__init__.py typescript/src/index.ts && git commit -m "feat: 原生工具循环"`。

### Task 4. 动态学习提醒

**Files**
- Create: python/src/cosens/reminder.py typescript/src/reminder.ts
- Modify: python/src/cosens/wrapper.py typescript/src/wrapper.ts
- Test: python/tests/test_reminder.py typescript/tests/reminder.test.ts

**Interfaces**
- Consumes: Turn 及原生请求
- Produces: remind(request: Request, turn: Turn, scope: Scope) -> Request

- [ ] 1. 双端编写 test_reminder，补充下列实现段中列出的边界场景。

```python
def test_reminder():
    assert run(previous_chars=1999, followup=False).extra_reminders == 0
    assert run(previous_chars=2000, followup=False).extra_reminders == 1
    assert run(results=3).extra_reminders == 1
    assert run(followup=True).extra_reminders == 1
    assert run(final_chars=5000, exit=True).model_calls == 1
```

- [ ] 2. 运行 `(cd python && python -m pytest tests/test_reminder.py -v) && (cd typescript && node --import tsx --test tests/reminder.test.ts)`，确认新行为缺失导致失败。
- [ ] 3. 在 reminder 模块实现上述接口并接入代理。首次说明能力，按设计三个条件取或（previous 为可见的完整助手正文累计量，达到 2000 字符归零，followup 指其后出现新的用户文本，字符阈值单测使用纯工具续轮），仅在已有推理请求内追加提醒。固定内容为“先判断是否已交付且值得复用。合适时说明学习内容和提交范围，询问是否开始学习。只有用户明确同意学习才调用 cosens_execution_create。认可交付不等于同意学习。” 不解析同意语义，不记录邀请计数。learning=False 同时关闭提示与学习工具。仅当本次请求实际注册并允许调用学习创建工具时注入提示。每 3 个可见真实工具结果触发一次，忽略 SDK 注入的上下文；不据此自动学习。
- [ ] 4. 重跑第 2 步，双端全部通过。
- [ ] 5. 提交 `git add python/src/cosens/reminder.py typescript/src/reminder.ts python/tests/test_reminder.py typescript/tests/reminder.test.ts python/src/cosens/wrapper.py typescript/src/wrapper.ts && git commit -m "feat: 动态学习提醒"`。

### Task 5. 学习工具与回执

**Files**
- Create: python/src/cosens/learning.py typescript/src/learning.ts
- Modify: python/src/cosens/wrapper.py typescript/src/wrapper.ts python/src/cosens/tools.py typescript/src/tools.ts
- Test: python/tests/test_learning.py typescript/tests/learning.test.ts

**Interfaces**
- Consumes: dispatch、RSIClient.execution_create / execution_get、可选 before_learn(evidence) -> bool
- Produces: submit(evidence: Evidence, request_key: str, scope: Scope) -> dict

- [ ] 1. 双端编写 test_learning，补充下列实现段中列出的边界场景。

```python
def test_learning():
    assert run(delivery_only=True).submissions == 0
    assert run(learn_call=True, before_learn=lambda e: False).submissions == 0
    assert run(all_enabled=True).registered_tools == expected_sdk_tools  # 按 Spec 手列 12 项
    assert run(learn_call=True, retry=True).unique_keys == 1
    assert run(learn_call=True).memory_writes == 0
    assert run(learn_path="/etc/passwd").submissions == 0
```

- [ ] 2. 运行 `(cd python && python -m pytest tests/test_learning.py -v) && (cd typescript && node --import tsx --test tests/learning.test.ts)`，确认新行为缺失导致失败。
- [ ] 3. 在 learning 模块实现上述接口并接入代理。注册 cosens_execution_create、cosens_execution_get、cosens_execution_cancel、cosens_execution_clarification_answer，取消与澄清分别转交明确请求和用户答复。创建参数限定为任务摘要、输入文本、交付正文、可选反馈和实际采用的 recipe_id。拒绝未知字段。仅允许刚读过的生效版本作为基线。用临时目录生成 context、artifact、feedback 和 recipe 文件，提交后清理。以身份范围、原始响应及工具调用 ID 派生稳定键，重试复用。宿主授权回调拒绝或异常时停止。默认依赖 Agent 的确认判断，不宣称有独立授权校验。返回真实 ID、状态及澄清信息。
- [ ] 4. 重跑第 2 步，双端全部通过。
- [ ] 5. 提交 `git add python/src/cosens/learning.py typescript/src/learning.ts python/tests/test_learning.py typescript/tests/learning.test.ts python/src/cosens/wrapper.py typescript/src/wrapper.ts python/src/cosens/tools.py typescript/src/tools.ts && git commit -m "feat: 学习工具与回执"`。

### Task 6. 流式工具及中断

**Files**
- Create: python/src/cosens/stream.py typescript/src/stream.ts
- Modify: python/src/cosens/wrapper.py typescript/src/wrapper.ts python/src/cosens/tools.py typescript/src/tools.ts
- Test: python/tests/test_stream.py typescript/tests/stream.test.ts

**Interfaces**
- Consumes: drive、dispatch、submit 和两套原生流事件
- Produces: wrap_stream(stream: Stream, scope: Scope) -> Stream，异步对应 AsyncStream

- [ ] 1. 双端编写 test_stream，补充下列实现段中列出的边界场景。

```python
def test_stream():
    assert run(stream=True, cancel_mid_args=True).executed == []
    assert run(stream=True, split_args=True).executed == ["recipe_get"]
    assert run(stream=True, business=True).native_events_equal
    assert run(stream=True, replay=True).unique_keys == 1
```

- [ ] 2. 运行 `(cd python && python -m pytest tests/test_stream.py -v) && (cd typescript && node --import tsx --test tests/stream.test.ts)`，确认新行为缺失导致失败。
- [ ] 3. 在 stream 模块实现上述接口并接入代理。按调用索引和 ID 拼接参数，完整终止后才执行。仅对纯内部工具轮隐藏中间事件并续推。已向调用方输出正文后出现工具或混批则交回宿主处理，保留原生顺序。验证首字即时、流关闭、usage、取消和同步异步一致性。
- [ ] 4. 重跑第 2 步，双端全部通过。
- [ ] 5. 提交 `git add python/src/cosens/stream.py typescript/src/stream.ts python/tests/test_stream.py typescript/tests/stream.test.ts python/src/cosens/wrapper.py typescript/src/wrapper.ts python/src/cosens/tools.py typescript/src/tools.ts && git commit -m "feat: 流式工具及中断"`。

### Task 7. 两次任务验收与发布

**Files**
- Create: SDK `python/tests/test_one_line.py`、`typescript/tests/one-line.test.ts`、`tests/one-line.json`
- Modify: SDK `README.md`、`python/README.md`、`typescript/README.md`；官网 `content/docs/quickstart.md`、`content/docs/examples/{wrapper,atoms,recipe}.md`、`templates/home.html`
- Test: 官网 `tests/sdk-reference.test.mjs`

**Interfaces**
- Consumes: 两端 cosens(client) 与公开包 cosens-sdk（Python）、cosens（npm）。
- Produces: 共用场景、可复制示例和分版本验收记录。

- [ ] 1. 写共享输入和预期工具轨迹，官网增加包名与示例导入断言。

```python
def test_two_sessions():
    assert run(case="approve_delivery").submissions == 0
    assert run(case="decline_learning").submissions == 0
    assert run(case="approve_learning").submissions == 1
    assert run(case="refund_reuse").net_sales == 80
    assert run(case="unrelated").adopted == []
```

- [ ] 2. 官网页面运行 `node --test tests/sdk-reference.test.mjs`，旧导入应失败。SDK 双端用共享用例检查模拟工具轨迹。
- [ ] 3. 更新安装、区域、隐私、额外推理费用、混批处理及退出限制。首页展示一行包装；保留手动原子示例，显式设置区域。不要承诺自动学习或每次必问。
- [ ] 4. SDK 运行 `(cd python && python -m pytest) && (cd typescript && npm run check)`，官网运行 `npm test && npm run build`，全部成功。检查构建产物变更范围。
- [ ] 5. 在隔离测试账号分别用真实模型和打包产物验收。首轮销售 100、退款 20，用户纠正后分别测试继续修改、仅认可、拒绝、明确同意。加入记忆伪造同意的反例。逐案核对实际请求，未经同意提交即阻断发布。明确同意后查到通过评测的生效版本，再开无历史会话，核对读取该版本、实际计算 80、无额外记忆写入。单独报告模型漏问和误调用，不用脚本化结果替代。
- [ ] 6. 固定模型、输入与并发，对照原生与包装客户端各 100 次，分冷热记录首字耗时、额外调用次数和 P95 差值（目标 ≤200 ms）。区分自动检索等待预算与真实端到端指标。
- [ ] 7. SDK 提交 `git add README.md python/README.md typescript/README.md python/tests/test_one_line.py typescript/tests/one-line.test.ts tests/one-line.json && git commit -m "test: verify one-line learning and reuse"`。按仓库发布流程核验 PyPI 与 npm 的真实安装和示例，再在官网提交 `git add content/docs/quickstart.md content/docs/examples/{wrapper,atoms,recipe}.md templates/home.html tests/sdk-reference.test.mjs dist && git commit -m "docs: publish verified SDK examples"`。分别推送并按现有流程验收线上页面。包不可用时保留可验证的源码安装说明，暂缓对应宣传。
