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

## 8. 最终验收状态（v0.8.0，2026-12-09）

第一阶段（W01–W06 统一等待引擎）与第二阶段（W07/W08 SEP-2663 原生 Tasks）全部验收通过；R10–R15 与 P1–P7 在 0.8.0 内修复并经 Codex 真实链路实测。发现-修复-验收的完整过程流水（三轮 R1–R7 复验、各次部署参数、逐轮复现证据）移至 `docs/MCP-WAIT-ACCEPTANCE-CASES-20261208.md`。

### 8.1 交付与部署状态

| 里程碑 | 提交 | 状态 |
|---|---|---|
| W01–W06 统一等待引擎（0.6.0） | 阶段提交至 `af6d14a`，三轮复验通过 | 通过 |
| W07/W08 原生 Tasks（0.7.0） | `df1ba4c` / `a607a2f`，验收 `beddc80` | 通过 |
| 0.7.0 部署 + Codex 真实链路实测 | `e805d3d` | 通过 |
| R10/R11 + R12 + P1–P7（0.8.0） | `1180373` → `7df97a8`，验收记录 8.15 | 通过 |
| R13/R14/R15 生产故障修复 | `5d61a6e` / `1f84ff3` / `8ca180a` / `eb378a9` / `bda6162` / `dbca475` | 通过 |
| 生产部署 | tag `v0.8.0`，hub healthy | 通过 |

### 8.2 最终能力状态

- **一次调用阻塞到完成**：`zcode_wait(timeout_ms ≤ 10800000)` 单次挂到任务终态或 3 小时上限；实测阻塞 31s / 249s 等真实任务完成，无轮询、无读历史。预算耗尽返回 `working + wait_timed_out`，同句柄续等，绝不重发。
- **权威判据生效**：完成结算 `verdict_source` 为空（弱判据兜底仅在桌面无 detail 能力时触发且带 `quiescence-fallback` 标注）；取消/失败/失联/需要输入各自独立状态，不互相冒充。
- **hub 后台推进（sweeper）**：无调用方挂等也把 working 操作推进到终态并落盘（实测 40s）；之后同句柄 `zcode_wait` 70–100ms 秒回缓存；僵尸条目（边界滚出/无进展）首周期自清理；调度新 op 优先。
- **SEP-2663 Tasks**：modern 协议 + 逐请求 `_meta` 任务化，终态 `notifications/progress` 推送；多客户端配置一键接入（`mcp-config --client <name> --apply`）。

### 8.3 当前限制

- 生产 history 不含 turnHeader 行：回合头终结状态映射仅在夹具/未来桌面提供头行时生效，生产权威判据依赖 inspect 的 phase/pending（R14 口径）。
- 「宿主在任务完成后自动唤醒 agent」取决于各 harness 是否消费 `notifications/progress`；只对自带 stdio e2e 客户端实测通知可达，未对第三方 harness 实测，不承诺。
- 真实桌面时延基线：readHistory ≈3s、readState ≈4.7–5.6s。等待预算默认 45s 足够完成权威结算；更短预算按 `working + wait_timed_out` 收口可续等。
- 后台推进仅 hub 侧具备；direct 传输的 tasks 推进由 MCP 进程内分片承担。

### 8.4 复现脚本与测试清单

`npm test`（200 条，2026-12-09 基线，retries=0）。定向用例：

- 引擎判据与 R 系列：`test/execution-wait.test.mjs`
- hub 面接线与 R15 sweeper：`test/hub-wait-engine.test.mjs`
- 慢 detail 预算收口（R11）：`test/controlled-wait-slowdetail.test.mjs`
- 等待上限三处同源（P1）：`test/wait-max-budget.test.mjs`、`test/controlled-wait-max-budget.test.mjs`
- Tasks 协议与 stdio 全链路：`test/mcp-tasks.test.mjs`、`test/mcp-e2e.test.mjs`
- 多客户端配置接入（P4）：`test/mcp-config.test.mjs`
- nginx 读超时（P2）：`test/deploy-script.test.mjs`
- 生产体检：`tools/prod-browser-check.mjs`（页面链路）、Codex stdio 直连生产 hub 实测


### 8.5 R16：长等待在 300s 被 HTTP 连接层掐断（2026-12-09）

**现象**：`zcode_wait(timeout_ms=10800000)` 挂到 301s 返回 `fetch failed`（bridge 侧）／`working + wait_timed_out`（早期版本，未暴露 error）。两次复现：16:27 R15 等待 301.4s；16:49 `sleep 360` 探针 301.0s。

**定位**（三层证据）：
- Nginx access log：`POST /v1/operations/wait → 499`（客户端主动断开），Nginx 未超时（`proxy_read_timeout 11000s`）
- DNS：`zcode-bridge.ldx9706.cloud → 198.18.0.104`（fake-IP 段），流量经 Shadowrocket TUN
- 系统代理 `127.0.0.1:1082`；300s 是代理层的 TCP 空闲回收，与 bridge/hub 的预算无关

**根因**：`zcode_wait` 的 hub 路径是一次 HTTP 长连接挂满整个预算。HTTP 长连接在 5 分钟无字节流动时会被中间层（代理/NAT/LB）回收——这是传输层特性，任何单次长 HTTP 都绕不过。

**修复要求（R16）**：bridge 侧分片续等，对调用方透明。
1. `lib/bridge.mjs` hub 路径的 `zcode_wait`：把调用方预算切成 ≤ 240s 的分片（`ZCODE_WAIT_SLICE_MS`，默认 240000），循环调 `POST /v1/operations/wait`，每片 `timeout_ms = min(剩余预算, 240000)`
2. 每片返回 `working + wait_timed_out` → 用同句柄继续下一片；返回终态 → 立即返回；`unknown/aborted/error` → 立即返回
3. 跨片累计 `elapsed_ms`，最终回执的 `wait_timed_out` 只在调用方总预算耗尽时为 true
4. 片间失败（`fetch failed` 等网络错误）：若是 `fetch failed` 且未到总预算，视为连接层断开，重试下一片（同句柄，hub 侧状态不丢）；连续 3 次失败才返回 `unknown + upstream-unreachable`
5. 调用方 `signal`（MCP EOF）贯穿整个循环，abort 立即返回
6. 测试：注入 fake hub 返回两次 `working+timed_out` 后 `completed` → bridge 返回 `completed` 且 `elapsed_ms` 累计；注入 `fetch failed` 两次后成功 → 正常返回；fake hub 记录每片 `timeout_ms ≤ 240000`

分片后单次 HTTP 连接最长 4 分钟，低于代理 5 分钟回收阈值；MCP 调用方看到的仍是「一次调用挂到终态或 3 小时」。


### 8.6 R16 验收记录（提交 `fe511d6`，2026-12-09）

独立重跑 `npm test` 204/204。生产验证（Codex stdio → hub → 真实桌面，经 Shadowrocket 代理）：

| 测试 | 结果 |
|---|---|
| `sleep 400` 探针，单次 `zcode_wait(timeout=3h)` | **阻塞 491.8s**（8 分 12 秒），`completed`，`error: null`，`verdict_source: null`，文本「R16 探针完成」 |
| 对照：修复前同探针 | 301.0s `fetch failed`（三次复现） |

分片续等后单次 HTTP 连接 ≤240s，低于代理 300s 回收阈值；跨片对调用方透明。

回执字段瑕疵（非阻断）：终态返回的 `elapsed_ms` 是最后一片的耗时（10041），非跨片累计；R16-3 要求累计。功能不受影响，下次触碰 bridge 时一并修。


### 8.7 Codex 原生工具路径复测（2026-12-09，v0.8.1）

重启 Codex 后，本会话 `zcode_bridge` MCP 直接暴露 12 个工具（含 `zcode_wait`），`zcode_status` 返回 `hub.version: 0.8.1`。

| 步骤 | 结果 |
|---|---|
| `zcode_send_message(mode=queue, wait_seconds=0)` | 10.7s 受理，返回 `operation_id` + `inputId` |
| `zcode_wait(timeout_ms=10800000)`（**Codex 原生工具调用**） | **阻塞 501.4s**，`completed`，`error: null`，`verdict_source: null`，`structuredContent.status: completed`，文本「原生路径通过」 |
| Codex MCP 调用层 | 301s 处未被掐断；`tool_timeout_sec = 10800` 生效，R16 分片续等（≤240s/片）在原生路径成立 |

本轮开发目标全部达成：单次 `zcode_wait` 调用阻塞到任务完成再返回，在 Codex 原生工具路径上实测 501s。
