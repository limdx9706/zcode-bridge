# MCP 长任务等待：跨 Harness 参考与 Bridge 改动清单

日期：2026-12-08。交付对象：原 ZCode 会话 `sess_c93f6c07-21ae-4b40-8288-70f1eccb6841`（zcodebr）。

目标：调用方发出任务后，由工具/客户端运行时等待本次执行结束；模型不必反复读取完整对话或检查执行中的文件。等待超时可以继续等待同一个句柄，任务只投递一次。完成后取得完整结果，再进行业务验收。

## 1. 选型与已拉取的参考

以 **Desktop Commander MCP** 为实际工具参考，以 **FastMCP** 的 Tasks 实现补充能力协商与客户端等待。GitHub 数据取自 2026-12-08 API；精确元数据与本地路径见 [repositories.json](research/mcp-wait-20261208/repositories.json)。

| 项目 | 采用依据 | 固定源码 |
|---|---|---|
| [DesktopCommanderMCP](https://github.com/wonderwhy-er/DesktopCommanderMCP) | 10,574 stars、1,329 forks；文档提供 Claude Code、Cursor、Codex、Gemini CLI 等配置；进程工具具有跨调用句柄、等待与完成状态 | `/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP`，`d8a8b1198ce7de0928b6865e92a7c0ea37ba4f6b` |
| [FastMCP](https://github.com/PrefectHQ/fastmcp) | 28,902 stars、2,705 forks；服务器/客户端框架，提供多客户端接入文档、原生后台任务、透明等待与兼容测试 | `/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp`，`789e5b88daa368c92b588b12b8d80b724aa9705d` |

采用度与口碑分开看：Desktop Commander 有[独立用户的正向使用反馈](https://www.reddit.com/r/ClaudeAI/comments/1o5s3e8/has_anyone_here_hooked_up_claude_desktop_with_a/)，也有公开的[客户端等待超时报障 #447](https://github.com/wonderwhy-er/DesktopCommanderMCP/issues/447)。这些支持其作为广泛采用的参考，不能据此宣称所有 harness 在所有版本均兼容。本次为网络调查与固定源码核查，未安装、启动或实测这两个上游服务。

## 2. 源码已经证明的机制

### 2.1 Desktop Commander：有界等待、保留工作、继续取结果

- 多客户端配置在 [README.md:324](/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP/README.md:324)，Claude Code、Codex、Gemini CLI 分别从 :367、:392、:420 起。
- 单次进程工具等待上限是 **50,000 ms**，为客户端请求超时留余量；等待结束后进程继续运行：[config.ts:15](/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP/src/config.ts:15)、[getProcessWaitLimit:78](/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP/src/terminal-manager.ts:78)。这个数值是该项目的策略，不是所有 harness 的协议保证。
- `read_process_output` 在服务端 `await waitForOutput()`；当前实现以 50 ms 内部检查等待输出/退出，模型无需自行计时：[improved-process-tools.ts:346](/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP/src/tools/improved-process-tools.ts:346)。它可能因新输出提前返回，不能直接当作 Bridge 的“整个任务完成”判据。
- 完成状态携带退出码/信号，已完成会话仍可读取：[improved-process-tools.ts:455](/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP/src/tools/improved-process-tools.ts:455)、[terminal-manager.ts:409](/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP/src/terminal-manager.ts:409)。该项目使用内存会话表，不能外推为服务重启后仍持久恢复。
- 工具描述明确写等待、状态和下一步，插件技能也教 `start_process → read_process_output`：[server.ts:925](/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP/src/server.ts:925)、[terminal SKILL.md:72](/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP/plugins/claude/skills/terminal/SKILL.md:72)。后者是研究资料，不是对 Bridge 的额外操作授权。
- 对应行为测试：[test-process-wait-config.js:107](/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP/test/test-process-wait-config.js:107)。

### 2.2 FastMCP：能力协商、透明等待与显式任务句柄

- 普通 `call_tool` 可由客户端扩展透明接住任务句柄，内部驱动到终态，再返回真正的工具结果：[TasksClientExtension:325](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/fastmcp_tasks/fastmcp_tasks/client.py:325)。显式调用则返回 `ToolTask`，可 `wait()`、`result()`；结果会缓存：[client.py:444](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/fastmcp_tasks/fastmcp_tasks/client.py:444)、[client.py:485](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/fastmcp_tasks/fastmcp_tasks/client.py:485)。
- **此固定版本的客户端采用内部轮询**，按服务器 `pollIntervalMs` 和退避等待，统一处理 `working/input_required/completed/failed/cancelled`，并用一个总 deadline 限制整个等待：[client.py:140](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/fastmcp_tasks/fastmcp_tasks/client.py:140)、[_drive_to_terminal:249](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/fastmcp_tasks/fastmcp_tasks/client.py:249)。它不是“所有客户端都有通知自动唤醒”的证据。
- 原生任务只在正确协议版本和请求能力同时匹配时启用；`optional` 对不支持的客户端走普通调用，`required` 才报缺失能力：[extension.py:253](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/fastmcp_tasks/fastmcp_tasks/extension.py:253)。自动协商还可回退旧握手：[client.py:140](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/fastmcp_slim/fastmcp/client/client.py:140)。
- 创建任务先保存上下文、关联、TTL，确认创建持久化后才返回句柄：[creation.py:100](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/fastmcp_tasks/fastmcp_tasks/creation.py:100)。Bridge 可复用这个顺序与恢复语义，无需引入该项目的 Python/Docket/Redis 技术栈。
- 透明等待、总超时和旧客户端回退的实际测试：[test_transparent_tasks.py:47](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/tests/tasks/client/test_transparent_tasks.py:47)、[旧客户端测试:130](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/tests/tasks/client/test_transparent_tasks.py:130)。

### 2.3 协议版本边界

[当前 Tasks 扩展说明](https://modelcontextprotocol.io/extensions/tasks/overview)使用 `io.modelcontextprotocol/tasks`、`tasks/get`、`tasks/update`、`tasks/cancel`；支持通知时通过订阅机制接收状态。它与 [2025-11-25 实验性 Tasks](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks) 的字段、方法与能力声明不能混用。

FastMCP 本地 [models.py:1](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/fastmcp_tasks/fastmcp_tasks/models.py:1)明确区分 SEP-2663 与 SEP-1686。本次固定实现的客户端仍以轮询驱动，说明“规范允许通知”“上游已实现通知”“当前 harness 已消费通知”必须分别验证。

Bridge 当前只声明三个较早的协议版本及 `tools` 能力：[mcp/server.mjs:7](/Users/lidongxin/Desktop/杂事/zcode-remote-bridge/mcp/server.mjs:7)。因此先交付普通 MCP 工具即可使用的等待能力，再做原生 Tasks 适配；不能只往 `SUPPORTED` 数组加一个日期。

## 3. Bridge 当前差距

| 位置 | 当前行为 | 本次要改变的结果 |
|---|---|---|
| [mcp/tools.mjs:56](/Users/lidongxin/Desktop/杂事/zcode-remote-bridge/mcp/tools.mjs:56) | 只有发送附带 `wait_seconds`，没有独立等待工具 | 发送后可继续等待同一次执行 |
| [lib/terminal.mjs:93](/Users/lidongxin/Desktop/杂事/zcode-remote-bridge/lib/terminal.mjs:93) | 每 3 秒读取历史，靠最后助手消息两次稳定返回 | 等待对应执行的权威终态和完整最终结果 |
| [hub/server.mjs:479](/Users/lidongxin/Desktop/杂事/zcode-remote-bridge/hub/server.mjs:479) | hub 再实现一遍同类等待，读取最近 200 条 full 历史 | direct/hub 共用判据，避免全文重复传输与两套规则漂移 |
| [lib/session-service.mjs:297](/Users/lidongxin/Desktop/杂事/zcode-remote-bridge/lib/session-service.mjs:297) | `submitSend` 内部有 inputId/消息边界；外层 send 主要返回 ack；wait=0 时不读边界 | 对所有已受理发送暴露稳定等待句柄，wait=0 也可恢复 |
| [hub/subscription-broker.mjs:28](/Users/lidongxin/Desktop/杂事/zcode-remote-bridge/hub/subscription-broker.mjs:28) | 已有 conversation V4 订阅和分发 | 复用订阅做服务端等待，保持页面与其他调用的订阅所有权 |
| [lib/session-service.mjs:140](/Users/lidongxin/Desktop/杂事/zcode-remote-bridge/lib/session-service.mjs:140) | `withDetail` 会走 `ensureYolo` | 新的只读等待路径不能顺带切协作/权限模式 |

## 4. 第一阶段改动清单：通用工具等待

以下为需实现的合同，字段名可按现有风格统一，行为必须保留。代码阶段先说明实际改动文件和验证范围，按阶段小提交；本清单本身没有实施状态。

### W01：稳定的本次执行身份

- 修改 `lib/session-service.mjs`、`lib/bridge.mjs`、`mcp/tools.mjs` 及必要的 hub 持久化模块。
- 在发送返回值中**增量**加入 `operation_id` 或等价稳定句柄，以及 `session_id/input_id`；旧 `ack`、`reply` 字段保持兼容。关联保存实际 device、workspace、command/input、native run、起始 revision/logEpoch 和完成范围。
- `wait_seconds=0` 也能稍后等待；注册观察与投递之间的事件空窗通过快照对账补齐。关联不能只按标题、消息文本或“会话当前空闲”。
- 接受回执后保存句柄；明确断线后如何恢复。重启无法确认原执行时返回“未知/需恢复”，不能当作成功，更不能自动重发任务。
- 参考 FastMCP 的“创建持久化后返回句柄”顺序；幂等投递复用原生 command ID。若需对外增加发送 `request_id`，作为可选字段并覆盖重复提交测试。

### W02：独立 `zcode_wait` 与 CLI `wait`

- 修改 `mcp/tools.mjs`、`lib/bridge.mjs`、`bin/zcode-remote.mjs`，增加必要 hub 路由。
- 建议输入：`operation_id`、`timeout_ms`、可选 `device`；不要求重复传 `text`。等待仅针对已存在的执行，不创建模型回合，不更改协作/权限模式，不自动回答问题。
- 一次调用内部等待；默认只在完成、失败、取消、需要输入或等待预算耗尽时返回。阶段性文字、普通工具结束、新输出不是默认唤醒条件。
- 兼容层默认等待预算建议 **45 秒**，为默认请求超时与网络留余量。配置可调整，但不能假设所有客户端都允许同一最大时长。返回请求预算、实际预算、耗时和续等句柄。
- 用 `structuredContent` 提供状态，配简短 `content`。至少区分执行 `status` 与 `wait_timed_out`：等待超时可以仍是 `working`，不能把它写成执行失败。
- 完成时返回本次最终回复/结果引用及完整性信息；等待超时、连接断开后仍能以原句柄继续等，**不得再次 send**。
- 默认等待不含取消执行语义；停止继续用明确的现有 stop/cancel 操作。参考 Desktop Commander 的等待上限与继续工作语义、FastMCP 的显式句柄。

### W03：统一等待引擎，复用事件并提供有限恢复

- 建议新建 `lib/execution-wait.mjs`（名称可调整），direct 与 hub 共用状态机；删除两处“文字长度稳定”作为任务完成依据的重复实现，旧 send-with-wait 接入同一引擎。
- hub 复用 V4 conversation 订阅；direct 使用现有官方会话状态/订阅能力。等待 Promise 放在调度临界区之外，不能占用 `codexCall` 独占位直到模型完成。
- 每个 waiter 独立 owner/reference；取消等待只释放自身订阅，不释放手机页面、其他会话或其他 waiter 的订阅。设备/窗口代际改变要重新核对目标身份。
- 事件丢失、连接重建或最后结果未齐时进行短快照/增量对账；确实没有事件能力时才用有界退避的轻量状态查询。正常等待不得每 3 秒拉 200 条 full 历史。
- deadline 覆盖订阅、重连、状态读取和结果收集全程。abort/timeout/异常路径均释放 waiter 资源，保留底层执行。

### W04：完成判据和结果完整性

- 在本次 `inputId/commandId/native run` 范围内确认终态；工具已结束、相关写入已结束，最后消息与工具结果已收齐，pending 不能被成功状态覆盖。
- 完成信号先于末条消息时，按 revision/序列边界补读或重同步后返回。会话后续又接新任务时，仍应能返回旧句柄对应的完整结果；不能要求整个会话永远空闲，也不能拿后续任务结果替代旧结果。
- 正确处理 send、queue、guide 的关联差异。阶段性“开始处理”回复即使标记 completed 且一段时间不变，也不能当任务结束。
- 明确 `scope=turn` 与原生 Goal 范围。只有确实取得并观察原生 Goal 身份时才能声称 Goal 完成；本期不具备该能力就明确只支持对应输入执行的完成，不把普通回合冒充 Goal。
- 已完成结果可重复读取；重复等待不重新执行。失败、取消、需要输入、失联/未知分别返回，不靠空回复或 `idle` 猜结果。

### W05：超时、恢复与结果体积

- 区分工具请求预算、一次等待预算、任务执行总期限、结果保留 TTL；重连和续等不能重置执行总期限。
- 按 owner/device/session 隔离句柄；结果返回前重新确认权限与目标。TTL 过期给明确错误，不能误配同名会话或复用过期结果。
- 最终回复默认摘要或合理上限；长结果给稳定引用/分页，完整性字段明确截断与否。状态观察、读取结果都不触发新模型请求。
- 先复用现有本地/Hub 存储完成轻量关联与结果留存，不为这一能力新增 Python 服务、Redis 集群或独立任务平台。

### W06：把正确使用方式放进工具描述和接入文档

- 更新 README 中/英文、CLI help、MCP 工具描述及本项目确有分发机制的技能/说明。
- 标准路径：`send(wait=0) → 保存 operation_id → zcode_wait → 如仅等待预算耗尽则同句柄续等 → 完成后一次性验收`。需要输入时使用现有 resolve 工具，再续等。
- 告诉调用方使用等待工具，不自行写“sleep + 反复读完整历史”、不因未回复重发任务、不默认检查执行中的业务文件。
- `zcode_wait` 仅在确实只读时声明 read-only/non-destructive annotations。wait/query 不进入 `ensureYolo` 等改变运行配置的路径。

## 5. 第二阶段：原生 Tasks 与可选通知适配

### W07：能力协商后接入原生任务

- 对当前原生 Tasks 版本做独立协议 adapter，底层仍复用同一执行/结果引擎。优先 optional 能力：只有客户端明确声明正确版本与扩展时，才返回 `CreateTaskResult`；否则继续普通工具返回。
- 若支持 2026-07-28，完整实现其发现、元数据与结果模型，不能只修改版本数组。若保留旧版实验性 Tasks，使用单独 adapter；不得混合 `ttl/pollInterval` 与 `ttlMs/pollIntervalMs`、旧 `tasks/result` 与新内联结果结构。
- 借鉴本地 FastMCP `extension.py:253` 的 capability gate、`client.py:325` 的透明结果驱动、`models.py:1` 的版本边界。不要求把 Bridge 重写为 FastMCP。

### W08：通知和宿主唤醒分别验证

- 支持订阅通知的客户端可接完成事件，去重并带可恢复游标/结果引用；不支持的客户端继续普通等待或标准任务查询。
- 区分 MCP 状态通知、progress 心跳、宿主恢复 agent 执行三个层次。必须有对应 harness 的实测记录，才可承诺“已结束本轮后仍能自动唤醒”；进度通知不得作为所有客户端都会重置总超时的依据。
- 所拉 FastMCP 客户端当前仍在内部轮询，不能将其描述为已解决跨 harness 的自动通知唤醒。完成通知可优化等待，但不能是无降级路径的唯一结果来源。

## 6. 按实际改动范围验证

先运行受影响现有测试；为等待状态机与协议兼容补必要行为测试，不为文案改动跑整套手机回归。完成第一阶段后先验收，再进入第二阶段。

| 验收组 | 必须覆盖的行为 |
|---|---|
| 投递身份 | send=0 后等待；重复 wait 只投递一次；queue 前一轮回复不能结算本次；guide 与后续新任务不串结果 |
| 真实终态 | 阶段性 completed 消息后仍有工具；完成事件早于最后消息；所有结果齐全后才返回完成；原生 Goal 范围不混淆 |
| 等待边界 | 大任务超过一次等待预算仍运行；原句柄续等能拿结果；deadline 含卡住的 RPC/重连；取消等待不停止任务 |
| 交互与故障 | pending/userInput；失败/取消/未知/失联；重复事件；Hub 重启与重连；TTL 过期；已完成结果重复读取 |
| 多端并存 | 手机页面 + Codex waiter + 另一个 waiter；等待不占调度独占位；释放订阅不影响其他 owner；设备/窗口代际变化 |
| 性能与体积 | 正常等待无全文历史轮询；长回复分页/截断声明；无无界 waiter、timer、result cache；短任务及时返回 |
| 客户端兼容 | 旧客户端普通工具可完成；Tasks optional 对未协商客户端不返回 task；协商客户端透明取得结果；未实现能力明确报告 |

参考测试定位：[DC 等待上限行为](/Users/lidongxin/Desktop/杂事/mcp-wait-references/DesktopCommanderMCP/test/test-process-wait-config.js:107)、[FastMCP 透明结果与总期限](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/tests/tasks/client/test_transparent_tasks.py:47)、[FastMCP 能力声明](/Users/lidongxin/Desktop/杂事/mcp-wait-references/fastmcp/tests/tasks/server/test_task_capabilities.py:16)。Bridge 对应扩展 `test/bridge.test.mjs`、`test/mcp.test.mjs`、`test/cli.test.mjs`、`test/s2-scheduling.test.mjs` 与订阅并存测试，状态机可增加独立测试文件。

真实 harness 先核对本机可用性，再选现有可用客户端做最小实际验证（优先当前 Codex 与另一个可用 harness）。记录 client/version、传输、协商协议、能力、调用预算、结果与证据。未安装或未实际运行的平台只标“有配置文档/未实测”，不算 PASS；不为凑矩阵自行安装多套环境。

## 7. 实施交付

1. 先读取本清单和本地参考，在原会话维护执行清单；确认实际改动文件与行为验收项后实现第一阶段。
2. 保留现有工作区 `docs/EXECUTOR-ABSORPTION-PLAN.md` 的未提交改动，不将它夹带进本任务提交。参考仓固定 commit，不在其上开发。
3. 提交工具/API、统一等待引擎、文档与相关测试；阶段提交只包含任务文件。部署、共享 Hub 重启按原会话已有授权处理，本清单不新增发布授权。
4. 完成后一次性交付提交号、实际客户端矩阵、测试结果、剩余限制与恢复入口。调用方在完成后验收，不要求中途高频读历史或检查业务文件。

本次调研交付只创建清单与证据元数据，未修改 Bridge 运行逻辑，也未宣称已实现上述能力。


## 8. 第一阶段验收记录（2026-12-08，Codex 独立复核）

对象：提交 `13a67d9`、`0e519d3`、`c9f4868`（基于 `f7c7274`）。独立重跑 `npm test` 145/145 通过；另用临时脚本对引擎与受控 hub 栈做确定性复现。

### 8.1 通过项

| 清单项 | 证据 |
|---|---|
| W01 句柄与幂等 | send 返回 `op_` 句柄；同 session+inputId 重复注册同句柄；wait=0 可续等；受控栈实测重复等待不重投 |
| W02 独立等待 | `zcode_wait` / CLI `wait` / `POST /v1/operations/wait` 三面齐；`structuredContent` 与 content 同源；只读（不走 ensureYolo）；旧 hub 返回 `hub-upgrade-required` |
| W03 订阅并存 | 页面订阅 + Codex waiter 并存实测：页面 resync 仍成功，上游 unsubscribe 计数 0 |
| W04 边界 | inputId 边界切片止于下一条用户行；queue 排队中不结算（实测 working）；pending 优先于完成 |
| W05 恢复 | operations.json 原子落盘；hub 重启后 completed 句柄按原句柄返回缓存结果（实测） |
| W06 文档 | README 中/英、CLI help、工具描述均含标准路径与“不重发/不轮询”指引 |

### 8.2 必修缺陷（阻断进入第二阶段）

| # | 清单项 | 缺陷 | 复现证据 | 修复要求 |
|---|---|---|---|---|
| R1 | W04 | **取消/失败误报为 completed**。`inspect` 只返回 `{running, pending}`，丢弃了 `control.phase`。用户点停止后 phase=`completedInterrupted`、无 activeWorks、无 pending，引擎判为 completed 并返回半截文本作为最终结果。 | 脚本 A：phase=completedInterrupted → 返回 `completed` | `inspect` 增加 `phase`；引擎 classify 区分 `completedSuccess`→completed、`completedInterrupted`/`error`→cancelled/failed。`error` 时带 `lastError` |
| R2 | W04 | **旧句柄被后续任务阻塞**。`running` 是会话级标志。旧任务已完成、新任务在跑时，旧句柄永远拿不到结果（readState 返回 running=true），只能超时。 | 脚本 C：旧句柄+新任务运行中 → `working, wait_timed_out` | 分类前先看边界内是否已静默。已静默且 **inputId 边界后、下一条用户行之前** 的回合头已终结（或 phase 非 running 且本轮无 activeWork），即可结算；会话级 running 仅作参考，不能单独阻塞旧句柄 |
| R3 | W04 | **失联与运行中不分**。任务进行中桌面失联，readHistory 持续抛错/`ok:false`，引擎 `continue` 直到预算耗尽，返回 `working + wait_timed_out`，提示“执行仍在进行”。调用方按提示续等，永远等不到失联信号。 | 脚本 N：进行中关夹具 → `working`，message 引导续等 | 区分“读不到”与“还在跑”。连续 N 次读取失败（建议 3 次）且期间无任何成功读取 → 返回 `status: unknown` + `error: upstream-unreachable`，保留句柄可续等；不要用 working 掩盖失联 |
| R4 | W05 | **结果 TTL 在 wait 路径不生效**。`get()` 过期时返回 `result_expired:true`，但 `wait()` 直接读 `operations.get()` 裸条目，过期后仍返回旧 result；且 `render` 用 `entry.result_expired`（不存在）。 | 脚本 F：get 过期 true，wait 仍带 result | `wait()` 开头复用 `get()` 的 TTL 判断；render 以函数内计算结果为准 |
| R5 | W03 | **取消等待泄漏**。`wait(readers, id, {budgetMs})` 没有 abort/signal 入参。MCP 客户端断开、HTTP 请求 abort 后，引擎继续轮询到预算结束（实测 1.5s 预算内 74 次读）。清单要求“abort/timeout/异常路径均释放 waiter 资源”。 | 脚本 B：放弃后 74 次读 | 增加 `signal` 入参；hub 路由与 bridge 透传 `req.aborted`/`AbortSignal`；abort 时立即停止轮询并返回，不结算 |
| R6 | W03 | **多 waiter 无合并**。同句柄并发两个 wait，各自独立轮询（实测 history 读 4 次 = 2 waiter × 2 轮），没有 owner/reference 语义。hub 侧 `callRead` 只合并同 key 在途读，两次 wait 的轮询节奏不同步，合并不到。 | 脚本 G：双 waiter 4 次读 | 引擎内按 operation_id 合并 waiter：首个 waiter 驱动读取，其余挂起等待终态；或每个 waiter 注册 owner，读取由单飞行共享。取消一个 waiter 不影响其他 |
| R7 | W04 | **guide 模式边界不可靠**。guide 是对当前回合插话（steer），返回的 inputId 对应用户行会插在回合中间。`sliceFresh` 以该用户行为起点、下一条用户行为终点，取到的是“插话后的剩余回合文本”，不是 guide 请求的答复。 | 代码审读 `sliceFresh` + renderer steer 语义 | 本期要么在工具描述/README 明确 guide 句柄语义为“插话后至下一条输入前的回合尾部”，要么 guide 不返回 operation_id。二选一，不能默认承诺与 send 相同 |

### 8.3 非阻断建议

- `render()` 第 258 行 ``...(terminal && entry.state !== status && status !== 'working' ? {} : {})`` 是空操作，删除。
- `create()` 未返回 `operation_id`，但 README 写“每次 send / create 受理后都会返回”。补 register 或改 README。
- `hub-upgrade-required` 的 message 仍写 "<0.4.0"，与 `requiredHubVersion: 0.6.0` 不一致。
- 直接调用 `createSessionService()` 不注入 engine 时仍走旧 `waitForReply`，与“删除两处文字稳定判据”不符；建议 engine 必注入或去掉回退分支。

### 8.4 结论

第一阶段 **未通过**。R1–R7 修复后重新验收，通过后再进入第二阶段（W07/W08）。


### 8.5 复验记录（第二轮，提交 `53f488e` / `53fa27c`）

独立重跑 `npm test` 152/152 通过。R1–R7 定向复现结果：

| # | 复现结果 | 判定 |
|---|---|---|
| R1 | phase=completedInterrupted → `cancelled`；phase=error → `failed` + `last_error` | 通过 |
| R2 | 旧句柄 + 新任务 running → `completed`，返回旧结果 | 通过 |
| R3 | 连续读失败 → `unknown` + `error: upstream-unreachable` | 通过 |
| R4 | 结果 TTL 过期 → `result: null` + `result_expired: true` | 通过 |
| R5 | abort → `aborted: true`，驱动者停止轮询 | 通过 |
| R6 | 双 waiter 合并，history 读 2 次（单驱动） | 通过 |
| R7 | guide 语义在工具描述/schema/README 中英均写明 | 通过 |

### 8.6 第二轮残留缺陷（阻断进入第二阶段）

| # | 清单项 | 缺陷 | 复现证据 | 修复要求 |
|---|---|---|---|---|
| R8 | W03 | **非驱动 waiter 的 abort 不即时生效**。R6 合并逻辑中，`drive` 只接收首个 waiter 的 `signal`；后续挂起 waiter 被 abort 时，要等驱动者的预算耗尽才能返回。清单要求“取消等待只释放自身订阅”。 | 脚本 R6b：挂起 waiter B abort 后 1869ms 才返回（预算 2000ms） | 每个 waiter 的 `signal` 独立监听：挂起 waiter 被 abort 时立刻返回 `aborted: true`，不影响驱动者与其他 waiter；驱动者被 abort 时按现有逻辑交接 |
| R9 | W04 | **turnClosed 跳过 phase 检查，丢失取消信号**。`classify` 在 `turnClosed=true` 时跳过 phase 映射。若旧任务被用户停止后又在同会话发新任务，旧句柄会被判 `completed` 而非 `cancelled`。 | 脚本 R2b：旧任务 stopped + 新任务 → `completed` | 边界切片内的回合头（turnHeader 行）带有 `state`（completedSuccess/completedInterrupted/error）。从历史行里取本回合的终结状态，不依赖会话级 `phase`；会话级 phase 仅在无回合头信息时作兜底。若摘要行不含回合头，扩展 `summarizeMessage` 保留该字段 |

### 8.7 第二轮结论

R1–R7 修复有效。R8、R9 修复后重新验收，通过后进入第二阶段（W07/W08）。


### 8.8 第三轮复验记录（提交 `af6d14a`）

独立重跑 `npm test` 156/156 通过。定向复现：

| # | 场景 | 结果 | 判定 |
|---|---|---|---|
| R8 | 挂起 waiter B abort → 立即返回 `aborted: true`（0ms），驱动者 A 不受影响、按自身预算结算 | 通过 |
| R9 | 旧任务 stopped（回合头 completedInterrupted）+ 新任务 running → `cancelled` | 通过 |
| R9b | 回合头 completedSuccess → `completed` | 通过 |
| R9c | 回合头 running、未收口 → `working` + 超时（阶段性文本不结算） | 通过 |
| everSucceeded | 残留未声明变量已删除；R3 失联判定恢复正常 | 通过 |

### 8.9 第一阶段结论

**第一阶段（W01–W06）验收通过。** 提交范围 `13a67d9`…`af6d14a`。可进入第二阶段（W07/W08）。


### 8.10 第二阶段验收记录（提交 `df1ba4c` / `a607a2f`，0.7.0）

独立重跑 `npm test` 164/164 通过。协议适配器定向复现 7 组：

| # | 场景 | 结果 | 判定 |
|---|---|---|---|
| T1 | 协商门：modern+声明→true；modern 未声明→false；旧日期+声明→false | 通过 |
| T2 | 逐请求门：send+_meta→task；send 无 _meta→内联；wait 工具→内联；未协商→内联 | 通过 |
| T3 | create→`resultType:task`+pollIntervalMs 2000+ttlMs 24h；get(working)→`complete`+working；get(completed)→内联 result+structuredContent；cancel→跟踪取消；再 get→cancelled | 通过 |
| T4 | 未知 taskId → -32001 | 通过 |
| T5 | failed → error.message=last_error，无 result 字段 | 通过 |
| T6 | input_required → inputRequests | 通过 |
| T7 | 带 progressToken 的任务终态恰好发 1 条 notifications/progress（token 回带） | 通过 |

审读中排除的疑点：`working` 时 `resultType: 'complete'` 符合 SEP-2663（参考 fastmcp models.py:113 “tasks/get 本身即 complete”）；`tasks/cancel` 只取消跟踪不停止执行，与 README 声明及 zcode_wait 取消语义一致。

e2e 全链路（真实 stdio MCP 子进程 → 真实 hub）：2026-07-28 握手宣告扩展 → tasked send → CreateTaskResult → tasks/get 至 completed → 内联 reply → 终态 progress 通知恰好 1 条。

### 8.11 第二阶段结论

**第二阶段（W07/W08）验收通过。** 范围限制如实声明：可任务工具仅 `zcode_send_message`；`tasks/update` 不支持；W08 仅验证服务端通知可达，未对任何第三方 harness 实测自动唤醒。

### 8.12 待用户决定

- **部署**：生产 hub 仍为 0.5.0。0.6.0 + 0.7.0 共 8 个功能提交（`13a67d9`…`a607a2f`）未发布。部署/共享 hub 重启沿用原会话授权。
- **真实 harness 矩阵**：Codex Desktop（zcode_bridge MCP）路径有配置、未实测；FastMCP 等第三方客户端未安装。若要声明跨 harness 兼容，需补实测。


### 8.13 部署记录（2026-12-08）

| 项 | 结果 |
|---|---|
| 部署方式 | 按 `docs/LOCAL-OPERATIONS.md` 标准流程：rsync 源码 → `deploy/deploy.sh` |
| 部署前 | hub 0.5.0 healthy；镜像打 tag `zcode-bridge-hub:rollback-20261208-v050`；源码 `ops/wait-070-20261208/source-before-v050.tgz`；Nginx 配置备份同目录 |
| 部署后 | hub **0.7.0** healthy；`capabilities.wait: true`；公网 `/healthz` 200 |
| 完整性 | `.env` / 三份 token 的 sha256 与部署前一致；Nginx 站点配置与备份逐字节相同 |
| 磁盘 | 96%（余 1.8G，部署前 1.9G） |
| 回滚 | `docker tag zcode-bridge-hub:rollback-20261208-v050 zcode-bridge-hub:local && cd /opt/zcode-bridge && docker compose -f hub/compose.yml up -d` |

### 8.14 Codex 真实链路实测（2026-12-08）

路径：Codex 本机 stdio MCP 子进程（`mcp/server.mjs` 0.7.0）→ 生产 hub 0.7.0 → 真实桌面 ZCode（会话 `sess_c93f6c07`，协议 2025-06-18）。两次实测均取得正确结果。

| 步骤 | 实测 #1 | 实测 #2 |
|---|---|---|
| initialize / tools/list | server 0.7.0；12 工具，含 `zcode_wait` | 同 |
| send(wait=0) | 5.8s 受理，`op_9232f7c5…` | 5.1s 受理，`op_bb937470…` |
| zcode_wait | 17.8s → `completed`，result `链路验证通过` | 3s 预算 → `working`+timed_out（4.8s）；再等 → 5.6s `completed`，result `第二次验证通过` |
| 重复 wait | 0ms 返回缓存，文本相同 | — |
| 投递次数 | 历史中 QA 用户行恰好 1 条 | — |

实测暴露两项缺陷（阻断“生产可用”结论）：

| # | 缺陷 | 证据 | 修复要求 |
|---|---|---|---|
| R10 | **hub 路径 send 返回值缺 `inputId`**。`service.send()` 已返回 `inputId`，但 hub `handleSend` 重新组装响应体时只取 `session/mode/ack/reply/operation_id`。direct 面有、hub 面没有，两面不一致；调用方拿不到 `input_id` 无法自行对账。 | 实测 #2 keys=`[ok,session,mode,ack,reply,operation_id]`，`inputId` 仅藏在 `ack.result.inputId` | `hub/server.mjs` handleSend 响应体补 `inputId: submitted.inputId`；`zcode_wait` 的 `operation` 对象已带 `input_id`，send 面对齐 |
| R11 | **等待预算被状态读取撑爆**。`wait(timeout_ms: 3000)` 实际 `elapsed_ms: 4842`（超 61%）。引擎 `remaining` 只在 sleep 前检查，随后 `readState` 走 `inspectOnly`（attach→detail→detach 三次 RPC）可能 1–2s，classify 完成即超预算。清单 W03 要求 deadline 覆盖状态读取全程。 | 实测 #2 wait#0：budget 3000 → elapsed 4842 | `readState` 接受剩余预算（传 signal 或 ttl），超预算即放弃本轮分类、按 working+timed_out 返回；`inspectOnly` 的 detach 走 finally 不计预算 |


### 8.15 R12 + P1–P7 验收记录（提交 `bd9e4c5`…`7df97a8`，0.8.0）

独立重跑 `npm test` 191/191。定向复现：

| # | 场景 | 结果 | 判定 |
|---|---|---|---|
| R12-S6 | 回合头 running + readState 挂起 | `working` + 超时，不结算 | 通过 |
| R12-S7 | 回合头 completedInterrupted + readState 挂起 | `cancelled` | 通过 |
| R12-S8 | 回合头 completedSuccess + readState 挂起 | `completed` | 通过 |
| R12-S9 | 无回合头 + readState 挂起 + 静默 | `completed` + `verdict_source: quiescence-fallback` | 通过 |
| R12-timer | 纯 Promise readState、无 keepAlive | 正常返回（ref'd 计时器） | 通过 |
| P1 | `waitMaxBudgetMs()` 默认 10800000；三处同源 | 通过 |
| P2 | deploy.sh `location /` 11000s、ws2 3600s | 通过 |
| P3 | 无 waiter，sweeper 在任务完成后 100ms 内推进到 completed 并落盘 | 通过 |
| P3b | waiter 驱动中 `workingOperationIds()` 排除 inflight | 通过 |
| P4-codex | TOML 文本级编辑：保留顶层注释/model/其他 server/行尾注释/custom_key；只更新 command/args/tool_timeout_sec；幂等不产生新备份；结果通过 tomllib 校验 | 通过 |
| P4-claude | JSON：`timeout: 10800000`，其他 server 与顶层键保留；坏 JSON 拒写 `invalid-config` | 通过 |
| P5/P6/P7 | README For AI agents、pair hint、工具描述 | 代码审读通过 |

### 8.16 部署记录（0.8.0）

`rsync` + `deploy/deploy.sh`，EXIT=0。hub **0.8.0** healthy，公网 200，密钥 SHA 一致，Nginx `location /` `proxy_read_timeout 11000s`。回滚镜像 `zcode-bridge-hub:rollback-20261208-v070`，备份目录 `/opt/zcode-bridge/ops/wait-080-20261208/`。

### 8.17 Codex stdio 真实链路实测（0.8.0）

路径：本机 stdio MCP（`mcp/server.mjs` 0.8.0）→ 生产 hub 0.8.0 → 真实桌面 ZCode（`sess_c93f6c07`，协议 2025-06-18）。

| 步骤 | 结果 |
|---|---|
| initialize / tools/list | server 0.8.0；12 工具；`timeout_ms` 描述含"最大默认 10800000" |
| send(wait=0) | 7.0s 受理，`op_83e49263…`，`inputId` 返回且与 ack 一致（R10 生效） |
| zcode_wait(timeout_ms=10800000) | **被接受**；26.5s → `completed`，result `0.8.0 链路验证通过`；`verdict_source: quiescence-fallback` |
| sweeper 验证 | send2 后不调 wait，25s 后 zcode_wait：仍耗 **9.0s** 才返回 `completed`（预期秒回缓存） |
| 投递次数 | 历史中 QA 用户行恰好 2 条 |

单次 `zcode_wait` 挂满全程的链路成立：40 分钟任务 = 1 次调用。

### 8.18 实测暴露：R13 真实桌面时延下 classifyCap 与 sweeper chunk 不成立

对真实桌面定向计时（3 轮）：`readHistory` 2835 / 3768 / 3079 ms；`readState`（attach→detail→detach）约 **3902 / 2947 / 2560 ms**。

| 现象 | 根因 |
|---|---|
| 第一条 wait 的 `verdict_source` 是 `quiescence-fallback` | `classifyCapMs: 1500` < 真实 readState 耗时，**生产上每次 classify 都超时**，回合头映射与 R1/R9 权威判据实际未生效，全部走弱判据兜底 |
| sweeper 25s 没推到终态 | sweeper `chunkMs: 2500`，单次 `readHistory` 就 3s，一个 chunk 吃不下一轮完整读取；5s 间隔 × 2.5s chunk，有效推进时间 <50% |

修复要求（R13）：
1. `classifyCapMs` 从固定 1500 改为按实测自适应：首次分类用较小 cap（如 2000）探测，超时则下一轮翻倍（上限 = min(剩余预算, 15000)）；或直接改为 `min(剩余预算, 10000)`——目标是在真实桌面 2.5–4s 的 readState 下**能拿到权威判据**。
2. sweeper `chunkMs` 默认从 2500 提到 ≥ 8000（覆盖一次 readHistory + 一次 readState），间隔保持 5s；或改为"上一轮结束即开始下一轮"的连续推进（无固定 interval），直到该条目终态。
3. 真实链路验收标准加一条：`zcode_wait` 完成时 `verdict_source` **不得**是 `quiescence-fallback`（正常路径必须走回合头/权威判据）；sweeper 推进后 wait 应 ≤500ms 返回缓存。


### 8.19 R14 验收记录（提交 `8ca180a` / `eb378a9`，2026-12-09）

独立重跑 `npm test` 195/195。ZCode 找到的根因：R11 引入的 `inspectOnly bounded` 里 `setTimeout` 的 delay 被写成 `reject()` 的第二参——`setTimeout` 缺 delay **恒立即触发**，`readState` 每次 ~1ms 就抛 `wait-budget-exhausted`。权威判据自 R11 起在生产上从未生效；单测全绿是因为引擎单测直接注入 `readState`，绕过了 session-service 这层。同时 R14 把静默兜底门控改为 cap 翻到顶（15000）后再超时 2 次。

部署后真实链路（Codex stdio → hub 0.8.0 → 真实桌面）：

| 测试 | 结果 |
|---|---|
| T1 单次 `zcode_wait(timeout=3h)` 阻塞等真实任务（读 3 文件 + 汇总） | **31.1s 阻塞到完成**，`completed`，`verdict_source: null`（权威判据），结果正确；`cap: 4000` 一次命中 |
| T2 sweeper 推进后 wait 秒回 | 清理僵尸后：**40s 推进到 completed，wait 71ms 秒回**，`verdict_source: null` |

「一次调用阻塞到任务完成再退出」已成立。

### 8.20 实测暴露：R15 僵尸 working 条目拖死 sweeper

生产 `operations.json` 里有 4 个 3–5 小时前的 `working` 条目（对应任务的 inputId 早已滚出 60 条历史窗口）。`sliceFresh` 找不到 inputId 行 → `inputFound=false` → `fresh=[]` → `stamp=null` → 永不触发 classify → 每个 30s chunk 耗尽后 `persist()` 写回 `working`。

sweeper 按 Map 插入顺序串行处理，每轮 4×30s=120s+ 全耗在僵尸上，新 op 排在后面永远轮不到。实测：有僵尸时新 op **180s 未推进**；清掉僵尸（停 hub → 改盘 → 起 hub）后新 op **40s 推进完成**。

这是生产故障模式：任何会话累积超过 60 条消息后，旧 op 全部变僵尸，sweeper 逐渐失效。

修复要求（R15）：
1. **边界滚出判定**：`inputFound=false` 且 `after_message_id` 也不在当前窗口内（历史窗口里找不到边界消息）→ 原执行已无法追踪，标 `unknown` + `unknown_reason: 'boundary-scrolled-out'`，从 working 列表移除。附 message 引导用 `zcode_read_session` 人工核对。
2. **无进展降级**：sweeper 对同一 op 连续 N 个 chunk（建议 3）没有任何状态推进（`_classifyTimeouts`、`stableCount`、`_classifyCapMs` 都未变化）→ 标 unknown，不无限重试。计数挂 entry 上。
3. **sweeper 调度**：按 `created_at` 倒序处理（新 op 优先），或每轮对单条目只给一个 chunk 后轮转，避免一条卡死拖住全部。
4. **load() 恢复**：磁盘上 `state: unknown` 的条目加载后不得回到 working。
5. 测试：构造 inputId 不在 60 条窗口内的 op → 断言一个 chunk 内变 unknown；构造 1 个僵尸 + 1 个新 op → 断言新 op 在 2 个 chunk 内推进到终态。

R14 本身通过；R15 修复后复验 sweeper 的「推进后秒回」在不清理僵尸的情况下也成立。


### 8.21 R15 验收记录（提交 `bda6162` / `dbca475`，2026-12-09）

独立重跑 `npm test` 200/200。部署后生产验证（Codex stdio → hub → 真实桌面）：

| 测试 | 结果 |
|---|---|
| 注入 2 个僵尸 working（inputId 不存在） | hub 启动后首个周期内标 `unknown / boundary-scrolled-out`，`_boundaryMisses: 4` |
| 有僵尸时发真任务（queue 模式，排在 ZCode 正在处理的任务后） | **40s 推进到 completed** |
| 推进后 `zcode_wait` | **70ms 秒回缓存**，`verdict_source: null` |

### 8.22 阻塞等待端到端记录（2026-12-09）

单次 `zcode_wait(timeout_ms=10800000)` 阻塞等 ZCode 完成 R15 修复：**249s** 返回 `completed`，result 内含完整交付文本（提交号、测试结果、逐项自验），`verdict_source: null`。过程中无轮询、无读历史。

R14 + R15 通过。「一次调用阻塞到任务完成再退出」与「sweeper 后台推进、重连秒回」在生产上均成立。
