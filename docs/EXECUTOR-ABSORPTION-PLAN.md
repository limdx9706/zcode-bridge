# ZCode Executor 功能吸收计划与验收清单

日期：2026-12-08｜核对基线：2026-12-10，bridge 0.9.6｜目标项目：`zcode-remote-bridge`

**状态**：等待与恢复、进度观察、诊断、多设备已随 0.6.0–0.9.6 交付；原生 Goal 的任务合同（P1-1）、生命周期控制（P1-2）、清单证据（P1-4）以及 `/goal` 接线（P0 第 2、3 项）未实施。各条现状写在条目开头，剩余验收项见 §5。

## 1. 想达到什么效果

让 Codex 能把完整开发任务交给 ZCode 桌面里的持久会话，持续看到进度，必要时纠错，最后独立检查结果。你可以在 ZCode 桌面继续看同一段对话，也可以从手机查看和操作。经过逐项验收后，再判断能否停用 executor。

通俗地说：bridge 已经像一条连接 Codex、手机和 ZCode 桌面的道路；本计划要补的是道路上面的“任务派发、进度跟踪、恢复和验收”。

**来源区别**：上游 executor 的派单、watch、doctor、闲时等是公开功能；原生 Goal、证据和整个目标等待是 `/Users/lidongxin/Desktop/AiLab/zcode-executor` 的本机定制实现，不应归功于上游。Fork 的改动大多针对 executor 的 app-server，不意味着 bridge 存在相同缺陷。

## 2. 当前基础和边界

- bridge 0.9.6 已有创建、查找、读取、发送桌面会话（`send / queue / guide`）、按句柄等待（`zcode_wait`）、回答交互、停止当前前台轮次、归档、置顶、多设备列表/选择/命名和 hub 一键升级。参考 [工具定义](../mcp/tools.mjs)、[接口实现](../lib/bridge.mjs)、[会话操作](../lib/session-service.mjs)、[等待引擎](../lib/execution-wait.mjs)、[README](../README.md)。
- `zcode_wait` 的 `completed` 表示本次输入触发的回合已结束，且没有本次任务留下的在途工作（后台 shell、子智能体、进行中的 Goal）；等待超时只返回 `working`，不取消任务。`zcode_stop_session` 只停止当前前台轮次，不等于暂停或取消整个 Goal。
- hub 已有共享订阅、连接恢复、常驻主动重连、只读观察和 hub 侧排队：参考 [订阅代理](../hub/subscription-broker.mjs)、[上游连接](../hub/upstream.mjs)、[观察事件](../hub/observe.mjs)、[hub 等待引擎](../hub/hub-wait-engine.mjs)。不要另建一条桌面远控连接来实现任务管理，避免抢占单终端名额。
- Codex 负责派发、监督、独立验收；ZCode 负责执行。用户在桌面仍应能观察、提问和继续对话。任务状态应区分桌面原生状态和 bridge 推断，无法确认时显示未知。
- 默认保留当前授权和权限行为；不引入额外审批环节。worktree 是按需隔离，不强制。
- 实际实现必须遵守项目 AGENTS.md、现有设计和用户既有要求，保护现有工作区；阶段性提交只包含本阶段授权文件。直接复制开源代码时检查原项目许可、版权和 NOTICE；本机定制代码先确认其来源和许可。

## 3. 前置检查与接线定位（P0）

价值：确认现有手机操作对应的代码入口和环境，直接把同一能力接到 Codex，避免重复实现或误操作现有会话。

**现状**：环境、版本兼容性和连接状态已有只读诊断入口（`zcode_status`、`zcode_list_devices` 的 `compatibility`、`zcode_hub_update(action: check)`）；手机与 Codex 共用 hub 是当前的运行形态。第 2、3 项（`/goal` 入口跟踪与接线）和第 4 项的显式优先级合同未做。

1. 检查 `git status`、当前分支、未提交文件和仓库规则；建立本阶段提交边界，不覆盖已有改动。确认 Node（项目要求 ≥22）、依赖、测试入口、Playwright 浏览器、ZCode 桌面、远控、hub 状态、设备、认证及相关版本。
2. 从手机现有 `/goal` 入口向下跟踪输入、发送、状态展示与现有 hub 转发，明确命令如何作用于当前桌面 `sess_`；复用已有发送链路。对暂停、恢复、取消、状态事件等逐项定位官方页面真实入口，按实际语义接线；不要把其他产品的 vendor 代码当作 ZCode 接口。
3. 使用隔离测试会话，按手机现有操作创建 Goal，随后经同一 hub 从 Codex 读取、操作并确认桌面同一会话的结果。记录必要的操作与测试结果即可，无需为用户已经说明的基本能力单设调研关卡。
4. 定义优先级合同：同一 hub、必要的队列或公平调度、Codex 控制请求优先于手机后台刷新，手机保持可交互；优先级不等于可强行取消用户已发操作。对官方远控另开连接导致的单终端限制如实告知。
5. 如果某个具体操作接线失败，查明并修复后重测；确实受到上游限制时写明该项及影响，同时继续完成其他独立条目，不把普通一轮回复冒充整个任务完成。

验收：环境和现有操作入口清楚；手机与 Codex 通过共享 hub 操作同一个桌面会话；逐项记录运行结果和未解决的具体问题。

## 4. 分阶段开发条目

每条的参考代码用于理解设计，不要求照抄；以 bridge 现有结构为准。

### P1-1 任务合同与派发

**现状**：未实施。派发入口是 `zcode_send_message` / `zcode_create_session` 的文本消息和 `operation_id` 句柄；没有任务合同、合同版本和任务 ID。

**价值**：把“请帮我做完”变成目标、范围、验证方式、完成标准都写清楚的任务，减少做到一半就结束。

- 参考上游 [任务模板](https://github.com/KyoMio/zcode-executor/blob/main/templates/task.md)、[技能工作流](https://github.com/KyoMio/zcode-executor/blob/main/skills/zcode-executor/SKILL.md)；bridge [会话服务](../lib/session-service.mjs)。
- 设计任务 ID、设备 ID、桌面 `sess_`、工作区、目标、范围、验收项、证据要求和截止规则；支持已有桌面会话与新建会话。
- 启动时保存任务合同和清单的不可变版本；修改要求使用新版本并记录变更。不得重用旧任务结果冒充新版本的结果。
- 派发复用手机远控已有的 `/goal` 操作路径，在同一桌面会话启动原生目标。
- 验收：任务 ID 映射到唯一桌面会话和设备；桌面能看到实际投递；合同版本可读回；参数错误不发消息；重复调用或结果未知不会悄悄制造第二个任务。

### P1-2 整个目标的生命周期

**现状**：未实施控制。等待引擎把进行中的 Goal 计为在途工作，Goal 未结束不结算 `completed`；没有 Goal 的状态读取、暂停、恢复、取消工具。

**价值**：不是看到 ZCode 回一句“我开始了”就结束，而是持续知道它在执行、等待人、暂停、失败还是准备验收。

- 参考本机 [goal-run.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/goal-run.mjs)、[goal-connection.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/goal-connection.mjs)、[goal CLI](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/cli/goal.mjs)、[本机 Goal 说明](/Users/lidongxin/Desktop/AiLab/zcode-executor/README.zh-CN.md)。
- 按官方手机页面的实际操作路径实现启动、状态、等待、暂停、恢复、取消；定义运行、等待输入、暂停中、已暂停、阻塞、失败、待验收、已验收、取消及未知等状态，映射保留原始状态与来源。
- `ready_for_review` 只代表执行端和证据满足提交验收条件；由 Codex 独立检查后才能标记已验收。
- 观察超时不取消运行；任务期限与等待期限分开；停止当前轮次和暂停/取消目标语义分开。无进展检测给出原因和时间依据，不能单凭长时间没有输出认定失败。
- 验收：覆盖成功、真实阻塞、待输入、失败、取消、暂停/恢复、任务期限和观察超时；只实现原生已验证的控制，不能把发送提示词包装成原生控制。

### P1-3 防重复、断线恢复和操作身份

**现状**：操作层已交付。每次受理返回稳定句柄（`operation_id`、`inputId`、`command_id`）；hub 句柄落盘，hub 重启后可按原句柄续等；发送回执未确认的句柄载入为 `unknown`，不自动重发；`upstream-reconnecting` 与 `send-unconfirmed` 区分未送达和结果未知；hub 侧排队按同一 commandId 发出；句柄绑定发起设备。证据见 [WAIT-RETURN-R21](WAIT-RETURN-R21-20261209.md)、[QUEUE-STEER-R25](QUEUE-STEER-R25-20261210.md)、[DEVICE-MANAGEMENT-R20](DEVICE-MANAGEMENT-R20-20261209.md)。

**价值**：断网或 Codex 重启后，不会把同一个开发任务派两次，也不会错把另一个会话的状态当成当前任务。

- 参考本机 [goal-operations.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/goal-operations.mjs)、[queue.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/queue.mjs)；bridge [连接恢复](../hub/upstream.mjs)、[请求身份](../lib/bridge.mjs)。
- 记录设备、会话、任务、合同版本、操作 ID、最近已知原生状态；持久写入使用原子操作及明确的并发控制。一个会话的活动目标不得冲突。
- 超时/断线后区分明确拒绝、已确认、结果未知；结果未知时先查询对账。无法证明时显示未知，不自动重复发送；恢复不另占桌面连接。
- 暂停、取消控制有明确顺序；旧操作不能覆盖新任务。重启后先对账再继续，不盲目重启执行。
- 验收：覆盖重复 start、两个客户端同时请求、请求已到达但响应丢失、hub 重启、桌面重启、陈旧操作、原生状态不可读和断线期间任务变化。验证一次任务不会被重复派发、不会跨设备或会话串数据。

### P1-4 清单、证据与 Codex 独立验收

**现状**：未实施，bridge 侧没有结构化清单与证据。现有做法是 `zcode_wait` 返回最终回复、`turns` 和 `background`，Codex 自行检查 diff 和测试后在同一会话发返工消息。

**价值**：ZCode 说“做好了”以后，能看到每条要求对应的代码和测试证据，由 Codex 最后把关。

- 参考本机 [goal-evidence.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/goal-evidence.mjs)、[goal-operations.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/goal-operations.mjs)；上游 [任务模板](https://github.com/KyoMio/zcode-executor/blob/main/templates/task.md)。
- 每项记录待做、进行中、完成、阻塞，附证据类型、路径/命令、结果、时间、合同版本；说明哪些是 ZCode 自报、哪些由 Codex 独立核验。
- 验收检查实际 diff、要求的行为和相称的测试。错误或缺证据时将问题反馈回同一桌面会话并复验；已有适用证据可以复用。
- 验收：缺项、过时版本、失败测试、无法读取证据时不能标记已验收；逐项有证据；实际改动与合同对应；修复后重新检查受影响项。

### P2-1 进度观察和对话关联

**现状**：快照形态已交付。`zcode_read_session` 加 `include_state` 返回待回答交互、`canStop` 和桌面输入队列；`zcode_wait` 以 `working` / `checkpoint` / `stalled` 回执报告进度；原生 Tasks（SEP-2663）提供 `tasks/get` 和终态通知。MCP/CLI 侧没有增量事件订阅；终态通知能否唤醒宿主取决于 harness，本仓只对自带 stdio 客户端实测。

**价值**：不用在一堆会话里猜任务在哪里，能看到进度、等待的问题和最新上下文。

- 参考上游 [watch 命令](https://github.com/KyoMio/zcode-executor/blob/main/lib/cli/watch.mjs)、[快照](https://github.com/KyoMio/zcode-executor/blob/main/lib/snapshot.mjs)；Fork [对话视图](https://github.com/OneStepAt4time/zcode-executor/commit/d54e79e9e136d3c444597d41b9caa2048492bc74)；bridge [observe](../hub/observe.mjs)、[订阅代理](../hub/subscription-broker.mjs)。
- 增加可供 MCP/CLI 消费的只读任务快照或事件：任务和会话身份、原生状态、当前清单、最新活动、待回答交互、更新时间、连接新鲜度及未知/失联原因。读操作不触发模型回复。
- 有手机界面变更时，提供到该桌面会话的入口；无事件能力时允许有限、退避的只读查询，不抢占 Codex 请求。
- 验收：多任务、多设备不串线；刷新和重连后可恢复；过期数据显示为过期；观察不产生新模型回合；最终状态与最终消息均完整可见。

### P2-2 最后消息完整性

**现状**：已交付。回合结束且无在途工作才结算；空正文的错误回合结算 `failed` 并带 `last_error`；回合进行中的插话（界面直接发消息或 `guide`）不构成回合边界，结果取回合最后一条输出；桌面失联返回 `unknown + upstream-unreachable`。证据见 [WAIT-RETURN-R21](WAIT-RETURN-R21-20261209.md)。

**价值**：任务显示完成时，最后一段回复和工具结果也已经到齐，避免漏掉真正的结论。

- 参考 Fork [等待结果前收取剩余流](https://github.com/OneStepAt4time/zcode-executor/commit/d4756891e32751f12c3d7cb7e2c8bfc606655d83) 和 bridge [会话服务](../lib/session-service.mjs)。
- 调查事件、回复与状态的顺序；设计完成后的权威快照对账或明确的稳定边界。网络断开/快照不可用时返回不确定，不宣称完整。
- 验收：受控事件中覆盖完成信号早于最后消息、分段消息、重复/延迟事件和断线；最终只返回一次完整内容，不能拿旧回复充当本次结果。

### P2-3 环境和连接诊断

**现状**：已交付。`zcode_status` 带上游重连状态，`zcode_list_devices` 带桌面版本兼容性，`zcode_hub_update(action: check)` 报告本地仓库、hub、桌面端版本与是否可部署；状态查询只读，不建连。

**价值**：发生故障时知道是桌面离线、认证失效、版本不兼容，还是任务本身卡住。

- 参考上游 [doctor](https://github.com/KyoMio/zcode-executor/blob/main/lib/cli/doctor.mjs)、pcaravello [版本兼容案例](https://github.com/pcaravello/zcode-executor/commit/1ec34e0ff596edde1622d626c07c6f1350b0a8a5)；bridge [status](../lib/bridge.mjs)、[README](../README.md)。
- 默认只读检查版本、连接、设备、已知能力和认证状态；明确诊断哪些检查可能联网、创建会话或产生模型费用。只对实际适用的链路提出修复建议，不直接搬 app-server 特有的环境变量。
- 验收：缺少认证、设备离线、hub 版本过旧、桌面能力未知时有区分和下一步；不泄露认证值；只读诊断不创建会话、不发送消息。

### P2-4 大任务历史与终端输出

**现状**：部分交付。`zcode_read_session` 单次最多 200 条（上游历史窗口实测约 77–80 条）；等待引擎在输入行滚出窗口后按时间锚点继续追踪。更早历史的分页读取和终端控制字符处理未做。

**价值**：任务跑得久、日志很大时仍能查看；终端里显示模型输出时不让控制字符影响显示。

- 参考 Fork [分块读事件](https://github.com/OneStepAt4time/zcode-executor/commit/f5fc2319f2cd96fe0308ddf67779932fb64fe05e)、[终端控制字符处理](https://github.com/hezhongtang/zcode-executor/commit/9ad713b71d137800af49daa0901bdebc96010e65)。
- 若新增持久事件日志，按位置增量读取，限制单次返回；终端展示时区分原文和安全显示，保留必要内容。无需为了本条额外引入大型日志系统。
- 验收：大记录分页不漏不重；分块边界、损坏尾行和重启游标可处理；显示不执行终端控制序列，机器可读输出保留正确语义。

### P3 按需研究：隔离与闲时算力

**现状**：未做，按需启动。

- **隔离**：需要并行修改时使用独立 worktree，单任务默认延续项目约定。参考 [上游 README](https://github.com/KyoMio/zcode-executor/blob/main/README.zh-CN.md)。验收要求不同任务不误改相同工作区、变更和提交可追踪。
- **闲时算力**：参考上游 [offpeak](https://github.com/KyoMio/zcode-executor/blob/main/lib/offpeak-send.mjs) 和 pcaravello [Start Plan 分支](https://github.com/pcaravello/zcode-executor/tree/start-plan-with-key)。先确认桌面协议、账号和当前产品规则；用户明确需要时再实施。不可为了支持闲时绕开桌面会话并声称桌面可见。
- **Windows / 多语言 / 模型审核**：Fork 有相应探索；本机当前使用 macOS 和中文，且不增加额外审批，这些不作为本次必做项。

## 5. 逐项测试与验收清单

执行者在每项后记录通过/失败/阻塞、命令或操作、证据路径、时间和版本。失败就定位、修改、重测；未验证不能勾通过。仅文档阶段不运行真实模型；开发后的测试按行为风险选择，优先复用现有测试。真实模型和 Playwright 需要以受控、最小成本的代表案例验证，不为凑数量重复消耗。

### 已交付条目的证据

等待、恢复、诊断和多设备的逐项证据记录在 [README](../README.md) 的「长任务等待」「多设备」「升级 hub」三节、[WAIT-RETURN-R21](WAIT-RETURN-R21-20261209.md)、[QUEUE-STEER-R25](QUEUE-STEER-R25-20261210.md)、[DEVICE-MANAGEMENT-R20](DEVICE-MANAGEMENT-R20-20261209.md)、[REVIEW-R19](REVIEW-R19-20261209.md)、[MCP-WAIT-ACCEPTANCE-CASES](MCP-WAIT-ACCEPTANCE-CASES-20261208.md) 和 [手机端验证台账](mobile-native-validation.md)，本页不重复。

### 剩余验收项（§4 中未实施的条目）

开工前

- [ ] 记录 Git 状态、受影响文件和既有未提交改动；检查 Node、依赖、桌面/远控、hub、设备、登录、Playwright 浏览器。
- [ ] 阅读并运行与变更相关的现有测试；核心入口为 `npm test`，必要时先运行具体 `node --test test/<文件>.test.mjs`。了解 [手机 Playwright 运行说明](mobile-native-runbook.md) 和 [现有用例](../test/pw/cases/)。
- [ ] 固定测试设备、工作区、临时任务、测试会话和清理方式；确认不影响真实任务，不输出认证值。

接线与并发

- [ ] 核对手机 `/goal` 操作的接线入口；逐项记录状态与控制动作的实际行为。
- [ ] 定义并验证手机高频刷新与 Codex 请求并发时的优先规则：Codex 请求能完成，桌面继续响应，状态一致。受控验证断线、恢复、桌面离线和 hub 重启；记录条件与观察，不能外推绝对保证。
- [ ] 手机与 Codex 通过同一个 hub 同时连接、读取和操作同一个测试会话；Goal 控制新增的路径无重复订阅、不互踢、不重复发送、不投错目标。

任务合同与 Goal 生命周期

- [ ] 从 Codex 在指定设备和工作区启动 Goal，拿到任务 ID 和桌面 `sess_`；桌面能看到该任务并继续对话。
- [ ] 任务合同和清单版本可追溯；两个客户端重复启动、超时但请求已经到达、恢复时原任务还活着、旧操作迟到，都不会重复派单或改变其他任务。
- [ ] 逐项验证协议支持的状态、控制和事件；不支持项显示不支持。`ready_for_review` 由 Codex 独立检查后才标记已验收。
- [ ] 执行者给出每项证据；Codex 发现失败后回到原会话返工，复验通过才标记已验收。缺项、过时版本、失败测试、无法读取证据时不能标记已验收。
- [ ] 任务期限、观察超时、暂停、取消、失败、阻塞、等待输入互不混淆；停止当前轮次与暂停/取消 Goal 分开。

大任务历史（按需）

- [ ] 大记录分页不漏不重；分块边界、损坏尾行和重启游标可处理；显示不执行终端控制序列，机器可读输出保留正确语义。

手机端 Playwright（Goal 相关界面有改动时必做）

- [ ] 使用项目已有 Playwright 环境和手机视口，逐条操作受影响界面，不只检查页面打开：任务入口/状态、打开对应对话、暂停/恢复/取消（以协议实际支持为准）。
- [ ] 记录截图、trace、断言和错误日志；Playwright 是浏览器模拟，不写成真实手机、真实移动网络或原生输入法实机通过。

最终交付

- [ ] 认证无效、设备离线、旧 hub、接口不可用、版本变化、未知状态时给出正确诊断；日志/证据不输出认证值。
- [ ] 更新 README、MCP/CLI 参数说明、支持能力矩阵、升级与回退说明；直接复制代码的许可和来源记录完整。
- [ ] 每阶段分别提交，只提交本任务文件；检查提交内容不包含其他工作区改动。
- [ ] 最终报告包含逐条验收、测试命令与结果、证据路径、桌面/手机模拟/真实服务各自覆盖范围、已知限制及每项任务的完成情况。

## 6. executor 退役判断

必须同时满足：① 你需要的 executor 功能逐项列出并替代或明确不再需要；② 同一桌面会话可见、可继续对话；③ 任务生命周期和恢复有真实协议与测试证据；④ Codex 可独立验收返工；⑤ 手机和 Codex 共用 hub 的代表场景验证通过；⑥ 断线、去重、数据隔离通过；⑦ 还需要的技能、任务模板和许可记录已经迁移。

仅有普通消息收发、模拟器测试或执行端自报完成，不足以认定可退役。若某项具体控制或恢复能力仍未接通，应报告缺口和替代程度，不卸载或声称等价。

## 7. 参考来源索引

- 上游仓库：[KyoMio/zcode-executor](https://github.com/KyoMio/zcode-executor)，Apache-2.0；本机 bridge 为 AGPL-3.0-only，直接复制需核对许可和 NOTICE。
- 本机定制执行器：`/Users/lidongxin/Desktop/AiLab/zcode-executor`；Goal 文件在 `lib/goal-*.mjs`。
- 公开 Fork：[OneStepAt4time](https://github.com/OneStepAt4time/zcode-executor)、[AlexCawl](https://github.com/AlexCawl/zcode-executor)、[pcaravello](https://github.com/pcaravello/zcode-executor)、[hezhongtang](https://github.com/hezhongtang/zcode-executor)、[lineCode](https://github.com/lineCode/zcode-executor)。其中后两个默认分支没有领先上游的独有提交；hezhongtang 另有安全审计分支。
- 本计划的代码与公开资料基线：2026-12-08 拟定，2026-12-10 按 bridge 0.9.6 核对；实施时重新检查版本与代码，避免照着过期接口开发。
