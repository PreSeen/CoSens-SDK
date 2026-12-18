# 一行接入 US Dev 验收记录

2026-12-18，使用独立合成 Virtual User `vu_ceadce9d529f458b9b36f9e0d14a9ce6`、US Dev RSI 和 `friday/qwen3.8-27b`。测试数据均为合成销售金额；该用户保留以供追查。未使用生产账号或写入生产数据。

验收基础为 SDK 提交 `3529e2d9297122b2ddf7a6578386f1b4bbd77c4f`。最后一次复用测试时，Python wrapper 另有尚未提交的 stream helper 改动（文件 blob `94fddd4ce82e7b6a644b72bba6249ab69707bcc1`）；本次实际调用为非流式 `chat.completions.create`，该改动不在调用分支上。

| 环节 | 结果和证据 |
| --- | --- |
| 模型协议 | 真实 US Dev 模型接受成对的 SDK 上下文工具历史，返回 200 和 stop。仅验证 Chat 路径。 |
| 用户纠正 | 销售总额 100、退款 20，修订报告正确得到 80 万元。Agent 没有主动提出学习邀请。 |
| 用户主动要求学习 | Agent 调用学习工具，回执 `execution_0a7139df2a5f42e0a19b3893caf56ddc` 最初为 queued。Agent 当时错误承诺未来会自动应用，见 SDK Issue #52。 |
| 后台结果读回 | `status=completed`、`stage=done`、`result.test_status=passed`、`result.published=true`、`result.provisional=false`。Recipe `recipe_ed24910f42c6447981d0f2a7d203daf7` 的 active 版本与 Execution 版本 `version_c8a8195ee44d4070ab864f983a13c58a` 一致。 |
| 全新会话复用 | 仅给本周销售 150、退款 30，记录到 `cosens_recipe_get` 调用上述 Recipe，模型给出净销售额 120 万元及退款率 20%。 |
| 无关任务 | 温度换算 68°F 得 20°C，未调用 Recipe 工具。 |

## 边界与缺口

- 模型第一次修订报告后未发出学习邀请。明确要求学习才触发提交；单次实验不能估计提示触发率。
- 修订报告虚构了日期；复用报告还写入没有提供依据的“内部默认阈值 10%”。因此计算正确和调用方法不等于整份报告可信。
- 自动 Memory recall 两次诊断为 timeout；本记录不证明记忆召回有效，也未证明 200ms 的端到端 P95 目标。
- 本次只验证 Python Chat 非流式、一个测试模型及单个测试用户。TypeScript、Responses、流式、跨区域、宿主拒绝和真实模型其他场景未在此实测。
- `queued` 时的过早承诺已登记为 SDK Issue #52。服务端导入 ZIP 的资源继承问题另见 cosens-rsi Issue #137。

2026-12-18 后续对同一测试用户以相同合成查询顺序调用 10 次 Memory recall，耗时分别为 870、129、125、125、110、116、113、101、124、107 毫秒。10 次均返回成功，其中首次超过当前 200 毫秒预算。这是小样本服务调用时间，不能推算端到端 P95；真实两轮对话的 recall 均报告 timeout。

Issue #52 修正后，使用相同 US Dev 模型和模拟 queued 工具回执重放：模型回复“已提交学习请求”“已排队”“学习尚未完成”，并询问是否稍后查询；本次未声称已发布、未来必然采用或主动通知。该次验证只覆盖一个模型和一次非流式 Chat 响应，不代表普遍保证。

对相同模型和短提示进行单并发交替对照，原生和包装客户端各 100 次均成功返回首个文本。原生首字 P50/P95 为 208.3/288.2 毫秒，SDK 为 350.8/639.7 毫秒，逐轮配对差值 P50/P95 为 141.7/333.3 毫秒，未达到计划中的额外 P95 不超过 200 毫秒的目标。SDK 100 次中 7 次出现检索超时。首次原生/SDK 分别为 577.4/639.7 毫秒，其余 99 次 P95 分别为 288.2/648.8 毫秒。仅覆盖 Python Chat 流式、单个短提示与单并发，见 SDK Issue #53。
