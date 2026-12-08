# ZCode Executor 功能吸收计划与验收清单

日期：2026-12-08｜目标项目：`zcode-remote-bridge`｜状态：计划，尚未实施

## 1. 想达到什么效果

让 Codex 能把完整开发任务交给 ZCode 桌面里的持久会话，持续看到进度，必要时纠错，最后独立检查结果。你可以在 ZCode 桌面继续看同一段对话，也可以从手机查看和操作。经过逐项验收后，再判断能否停用 executor。

通俗地说：bridge 已经像一条连接 Codex、手机和 ZCode 桌面的道路；本计划要补的是道路上面的“任务派发、进度跟踪、恢复和验收”。

**不预设技术结论**：目前还没有证据证明 bridge 能通过 ZCode 桌面远控操作原生 Goal。手机与 Codex 同时使用的无互踢效果也必须验证，不能仅靠设计保证。优先共用 hub，Codex 操作优先；如果现有协议无法实现，必须记录证据和影响，不得假装完成。

**来源区别**：上游 executor 的派单、watch、doctor、闲时等是公开功能；原生 Goal、证据和整个目标等待是 `/Users/lidongxin/Desktop/AiLab/zcode-executor` 的本机定制实现，不应归功于上游。Fork 的改动大多针对 executor 的 app-server，不意味着 bridge 存在相同缺陷。

## 2. 当前基础和边界

- bridge 0.5.0 已有创建、查找、读取、发送桌面会话，`send / queue / guide`，模型和设备选择、交互回答、停止当前轮次、归档、置顶。参考 [工具定义](../mcp/tools.mjs)、[接口实现](../lib/bridge.mjs)、[会话操作](../lib/session-service.mjs)、[README](../README.md)。
- `stop` 是停止当前前台轮次，不能直接等同于“暂停整个 Goal”。`wait_seconds` 等待消息，不能证明整个任务完成；等待超时不应默认取消任务。
- hub 已有共享订阅、连接恢复、只读观察：参考 [订阅代理](../hub/subscription-broker.mjs)、[上游连接](../hub/upstream.mjs)、[观察事件](../hub/observe.mjs)。不要另建一条桌面远控连接来实现任务管理，避免抢占单终端名额。
- Codex 负责派发、监督、独立验收；ZCode 负责执行。用户在桌面仍应能观察、提问和继续对话。任务状态应区分桌面原生状态和 bridge 推断，无法确认时显示未知。
- 默认保留当前授权和权限行为；不引入额外审批环节。worktree 是按需隔离，不强制。
- 实际实现必须遵守项目 AGENTS.md、现有设计和用户既有要求，保护现有工作区；阶段性提交只包含本阶段授权文件。直接复制开源代码时检查原项目许可、版权和 NOTICE；本机定制代码先确认其来源和许可。

## 3. 前置检查与方案定界（P0）

价值：先搞清楚桌面到底支持什么，避免投入后发现任务只存在后台，或把手机和 Codex 踢下线。

1. 检查 `git status`、当前分支、未提交文件和仓库规则；建立本阶段提交边界，不覆盖已有改动。确认 Node（项目要求 ≥22）、依赖、测试入口、Playwright 浏览器、ZCode 桌面、远控、hub 状态、设备、认证及相关版本。
2. 阅读现有远控服务注册、订阅代理和官方 UI 对应的 Goal 入口；查明桌面协议是否有 Goal 的查询、启动、暂停、恢复、取消及其事件。区分 UI 引用、真实可调用方法和实时行为；不要把其他产品的 vendor 代码当作 ZCode 支持的证据。
3. 在隔离测试会话中验证同一 `sess_`：桌面可见；经现有 hub 调用后桌面状态变化与回复一致；手机页面与 Codex 客户端同时连接。记录设备、版本、方法、请求/响应结构和结果，脱敏保存证据。
4. 判定三种结果：
   - **A 原生可行**：只通过现有 hub 将桌面原生 Goal 能力暴露给客户端，并实现下列任务层。
   - **B 只能部分控制**：明确哪些操作可用、哪些不可用。可实现有证据支撑的任务跟踪与 Codex 监督；不能宣称完整原生 Goal 或等效替代。
   - **C 不可行**：记录已验证范围和阻塞原因，完成不依赖它的功能；不得使用后台 app-server 冒充桌面同一会话、直接改 ZCode 数据库，或宣称可退役 executor。
5. 定义优先级合同：同一 hub、必要的队列或公平调度、Codex 控制请求优先于手机后台刷新，手机保持可交互；优先级不等于可强行取消用户已发操作。对连接中断、官方远控另开导致的单终端限制如实告知，不能对任何外部客户端承诺绝对不互踢。

验收：有可复现的能力矩阵、协议/事件证据、A/B/C 结论、环境检查结果、可行的连接策略；没有不确定项被写成已支持。真实服务不可用时标明阻塞，先完成可离线工作的部分，不伪造结论。

## 4. 分阶段开发条目

每条的参考代码用于理解设计，不要求照抄；以 bridge 现有结构为准。

### P1-1 任务合同与派发

**价值**：把“请帮我做完”变成目标、范围、验证方式、完成标准都写清楚的任务，减少做到一半就结束。

- 参考上游 [任务模板](https://github.com/KyoMio/zcode-executor/blob/main/templates/task.md)、[技能工作流](https://github.com/KyoMio/zcode-executor/blob/main/skills/zcode-executor/SKILL.md)；bridge [会话服务](../lib/session-service.mjs)。
- 设计任务 ID、设备 ID、桌面 `sess_`、工作区、目标、范围、验收项、证据要求和截止规则；支持已有桌面会话与新建会话。
- 启动时保存任务合同和清单的不可变版本；修改要求使用新版本并记录变更。不得重用旧任务结果冒充新版本的结果。
- 派发须使用相应桌面原生能力；支持程度受 P0 结论约束。
- 验收：任务 ID 映射到唯一桌面会话和设备；桌面能看到实际投递；合同版本可读回；参数错误不发消息；重复调用或结果未知不会悄悄制造第二个任务。

### P1-2 整个目标的生命周期

**价值**：不是看到 ZCode 回一句“我开始了”就结束，而是持续知道它在执行、等待人、暂停、失败还是准备验收。

- 参考本机 [goal-run.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/goal-run.mjs)、[goal-connection.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/goal-connection.mjs)、[goal CLI](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/cli/goal.mjs)、[本机 Goal 说明](/Users/lidongxin/Desktop/AiLab/zcode-executor/README.zh-CN.md)。
- 在 P0 确认可用的范围内实现启动、状态、等待、暂停、恢复、取消；定义运行、等待输入、暂停中、已暂停、阻塞、失败、待验收、已验收、取消及未知等状态，映射保留原始状态与来源。
- `ready_for_review` 只代表执行端和证据满足提交验收条件；由 Codex 独立检查后才能标记已验收。
- 观察超时不取消运行；任务期限与等待期限分开；停止当前轮次和暂停/取消目标语义分开。无进展检测给出原因和时间依据，不能单凭长时间没有输出认定失败。
- 验收：覆盖成功、真实阻塞、待输入、失败、取消、暂停/恢复、任务期限和观察超时；只实现原生已验证的控制，不能把发送提示词包装成原生控制。

### P1-3 防重复、断线恢复和操作身份

**价值**：断网或 Codex 重启后，不会把同一个开发任务派两次，也不会错把另一个会话的状态当成当前任务。

- 参考本机 [goal-operations.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/goal-operations.mjs)、[queue.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/queue.mjs)；bridge [连接恢复](../hub/upstream.mjs)、[请求身份](../lib/bridge.mjs)。
- 记录设备、会话、任务、合同版本、操作 ID、最近已知原生状态；持久写入使用原子操作及明确的并发控制。一个会话的活动目标不得冲突。
- 超时/断线后区分明确拒绝、已确认、结果未知；结果未知时先查询对账。无法证明时显示未知，不自动重复发送；恢复不另占桌面连接。
- 暂停、取消控制有明确顺序；旧操作不能覆盖新任务。重启后先对账再继续，不盲目重启执行。
- 验收：覆盖重复 start、两个客户端同时请求、请求已到达但响应丢失、hub 重启、桌面重启、陈旧操作、原生状态不可读和断线期间任务变化。验证一次任务不会被重复派发、不会跨设备或会话串数据。

### P1-4 清单、证据与 Codex 独立验收

**价值**：ZCode 说“做好了”以后，能看到每条要求对应的代码和测试证据，由 Codex 最后把关。

- 参考本机 [goal-evidence.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/goal-evidence.mjs)、[goal-operations.mjs](/Users/lidongxin/Desktop/AiLab/zcode-executor/lib/goal-operations.mjs)；上游 [任务模板](https://github.com/KyoMio/zcode-executor/blob/main/templates/task.md)。
- 每项记录待做、进行中、完成、阻塞，附证据类型、路径/命令、结果、时间、合同版本；说明哪些是 ZCode 自报、哪些由 Codex 独立核验。
- 验收检查实际 diff、要求的行为和相称的测试。错误或缺证据时将问题反馈回同一桌面会话并复验；已有适用证据可以复用。
- 验收：缺项、过时版本、失败测试、无法读取证据时不能标记已验收；逐项有证据；实际改动与合同对应；修复后重新检查受影响项。

### P2-1 进度观察和对话关联

**价值**：不用在一堆会话里猜任务在哪里，能看到进度、等待的问题和最新上下文。

- 参考上游 [watch 命令](https://github.com/KyoMio/zcode-executor/blob/main/lib/cli/watch.mjs)、[快照](https://github.com/KyoMio/zcode-executor/blob/main/lib/snapshot.mjs)；Fork [对话视图](https://github.com/OneStepAt4time/zcode-executor/commit/d54e79e9e136d3c444597d41b9caa2048492bc74)；bridge [observe](../hub/observe.mjs)、[订阅代理](../hub/subscription-broker.mjs)。
- 增加可供 MCP/CLI 消费的只读任务快照或事件：任务和会话身份、原生状态、当前清单、最新活动、待回答交互、更新时间、连接新鲜度及未知/失联原因。读操作不触发模型回复。
- 有手机界面变更时，提供到该桌面会话的入口；无事件能力时允许有限、退避的只读查询，不抢占 Codex 请求。
- 验收：多任务、多设备不串线；刷新和重连后可恢复；过期数据显示为过期；观察不产生新模型回合；最终状态与最终消息均完整可见。

### P2-2 最后消息完整性

**价值**：任务显示完成时，最后一段回复和工具结果也已经到齐，避免漏掉真正的结论。

- 参考 Fork [等待结果前收取剩余流](https://github.com/OneStepAt4time/zcode-executor/commit/d4756891e32751f12c3d7cb7e2c8bfc606655d83) 和 bridge [会话服务](../lib/session-service.mjs)。
- 调查事件、回复与状态的顺序；设计完成后的权威快照对账或明确的稳定边界。网络断开/快照不可用时返回不确定，不宣称完整。
- 验收：受控事件中覆盖完成信号早于最后消息、分段消息、重复/延迟事件和断线；最终只返回一次完整内容，不能拿旧回复充当本次结果。

### P2-3 环境和连接诊断

**价值**：发生故障时知道是桌面离线、认证失效、版本不兼容，还是任务本身卡住。

- 参考上游 [doctor](https://github.com/KyoMio/zcode-executor/blob/main/lib/cli/doctor.mjs)、pcaravello [版本兼容案例](https://github.com/pcaravello/zcode-executor/commit/1ec34e0ff596edde1622d626c07c6f1350b0a8a5)；bridge [status](../lib/bridge.mjs)、[README](../README.md)。
- 默认只读检查版本、连接、设备、已知能力和认证状态；明确诊断哪些检查可能联网、创建会话或产生模型费用。只对实际适用的链路提出修复建议，不直接搬 app-server 特有的环境变量。
- 验收：缺少认证、设备离线、hub 版本过旧、桌面能力未知时有区分和下一步；不泄露认证值；只读诊断不创建会话、不发送消息。

### P2-4 大任务历史与终端输出

**价值**：任务跑得久、日志很大时仍能查看；终端里显示模型输出时不让控制字符影响显示。

- 参考 Fork [分块读事件](https://github.com/OneStepAt4time/zcode-executor/commit/f5fc2319f2cd96fe0308ddf67779932fb64fe05e)、[终端控制字符处理](https://github.com/hezhongtang/zcode-executor/commit/9ad713b71d137800af49daa0901bdebc96010e65)。
- 若新增持久事件日志，按位置增量读取，限制单次返回；终端展示时区分原文和安全显示，保留必要内容。无需为了本条额外引入大型日志系统。
- 验收：大记录分页不漏不重；分块边界、损坏尾行和重启游标可处理；显示不执行终端控制序列，机器可读输出保留正确语义。

### P3 按需研究：隔离与闲时算力

- **隔离**：需要并行修改时使用独立 worktree，单任务默认延续项目约定。参考 [上游 README](https://github.com/KyoMio/zcode-executor/blob/main/README.zh-CN.md)。验收要求不同任务不误改相同工作区、变更和提交可追踪。
- **闲时算力**：参考上游 [offpeak](https://github.com/KyoMio/zcode-executor/blob/main/lib/offpeak-send.mjs) 和 pcaravello [Start Plan 分支](https://github.com/pcaravello/zcode-executor/tree/start-plan-with-key)。先确认桌面协议、账号和当前产品规则；用户明确需要时再实施。不可为了支持闲时绕开桌面会话并声称桌面可见。
- **Windows / 多语言 / 模型审核**：Fork 有相应探索；本机当前使用 macOS 和中文，且不增加额外审批，这些不作为本次必做项。

## 5. 逐项测试与验收清单

执行者在每项后记录通过/失败/阻塞、命令或操作、证据路径、时间和版本。失败就定位、修改、重测；未验证不能勾通过。仅文档阶段不运行真实模型；开发后的测试按行为风险选择，优先复用现有测试。真实模型和 Playwright 需要以受控、最小成本的代表案例验证，不为凑数量重复消耗。

### 环境与基线

- [ ] 记录 Git 状态、受影响文件和既有未提交改动；检查 Node、依赖、桌面/远控、hub、设备、登录、Playwright 浏览器。
- [ ] 阅读并运行与变更相关的现有测试；核心入口为 `npm test`，必要时先运行具体 `node --test test/<文件>.test.mjs`。了解 [手机 Playwright 运行说明](mobile-native-runbook.md) 和 [现有用例](../test/pw/cases/)。
- [ ] 固定测试设备、工作区、临时任务、测试会话和清理方式；确认不影响真实任务，不输出认证值。

### 协议与连接

- [ ] 提交 P0 能力矩阵和 A/B/C 结论；每项有真实桌面支持证据。
- [ ] 手机与 Codex 通过同一个 hub 同时连接、读取和操作同一个测试会话；检查连接数量、无重复订阅、互不挤掉。
- [ ] 手机高频刷新时 Codex 请求按约定优先并能完成；桌面继续响应，状态一致。受控验证断线、恢复、桌面离线和 hub 重启；记录条件与观察，不能外推绝对保证。
- [ ] 官方远控额外连接、不同进程 direct 等触发限制的情况有清晰提示；不静默重发或切换传输。

### 任务全生命周期

- [ ] 从 Codex 在指定设备和工作区启动任务，拿到任务 ID 和桌面 `sess_`；桌面能看到该任务并继续对话。
- [ ] 逐项验证协议支持的状态、控制和事件；不支持项显示不支持。
- [ ] 普通一轮结束不等同 Goal 完成；等待超时不取消；任务期限、暂停、取消、失败、阻塞、等待输入均不混淆。
- [ ] 两个客户端重复启动、超时但请求已经到达、恢复时原任务还活着、旧操作迟到：不会重复派单或改变其他任务。
- [ ] 任务合同和清单版本可追溯；执行者给出每项证据；Codex 发现失败后回到原会话返工，复验通过才标记已验收。
- [ ] 任务完成后最终消息与工具结果完整；重复事件、延迟事件、断线时不会误判完成或显示旧结果。

### 手机端 Playwright 逐项验收（有界面改动时必做）

- [ ] 使用项目已有 Playwright 环境和手机视口，逐条操作受影响界面，不只检查页面打开。分别覆盖任务入口/状态、打开对应对话、对话输入和回复、待回答交互、运行中状态、暂停/恢复/取消（以协议实际支持为准）。
- [ ] 验证至少两个设备或用受控桌面模拟设备切换；切换前后的任务、消息和状态不串线。桌面真实能力验证与模拟覆盖分开记录。
- [ ] 与 Codex 同时操作：手机刷新/切换、Codex 发送或查询，检查没有互踢、重复消息、错误目标或不合理阻塞。
- [ ] 断网、恢复、页面刷新、重复点击、长消息、窄屏与输入法可模拟部分逐项检查；记录截图、trace、断言和错误日志。
- [ ] 明确 Playwright 是浏览器模拟：不能把它写成真实手机、真实移动网络或原生输入法实机通过。现有手机功能的受影响回归仍需覆盖。

### 故障、安全边界和最终交付

- [ ] 认证无效、设备离线、旧 hub、接口不可用、版本变化、未知状态时给出正确诊断；日志/证据不输出认证值。
- [ ] 数据落盘、恢复、身份隔离、并发一致性及消息去重有行为测试；必要时测试大日志和终端控制字符。
- [ ] 更新 README、MCP/CLI 参数说明、支持能力矩阵、升级与回退说明；直接复制代码的许可和来源记录完整。
- [ ] 每阶段分别提交，只提交本任务文件；检查提交内容不包含其他工作区改动。
- [ ] 最终报告包含逐条验收、测试命令与结果、证据路径、桌面/手机模拟/真实服务各自覆盖范围、已知限制和 A/B/C 判定。

## 6. executor 退役判断

必须同时满足：① 你需要的 executor 功能逐项列出并替代或明确不再需要；② 同一桌面会话可见、可继续对话；③ 任务生命周期和恢复有真实协议与测试证据；④ Codex 可独立验收返工；⑤ 手机和 Codex 共用 hub 的代表场景验证通过；⑥ 断线、去重、数据隔离通过；⑦ 还需要的技能、任务模板和许可记录已经迁移。

仅有普通消息收发、模拟器测试或执行端自报完成，不足以认定可退役。若原生 Goal 不可通过桌面协议控制，应报告具体缺口和替代程度，不卸载或声称等价。

## 7. 参考来源索引

- 上游仓库：[KyoMio/zcode-executor](https://github.com/KyoMio/zcode-executor)，Apache-2.0；本机 bridge 为 AGPL-3.0-only，直接复制需核对许可和 NOTICE。
- 本机定制执行器：`/Users/lidongxin/Desktop/AiLab/zcode-executor`；Goal 文件在 `lib/goal-*.mjs`。
- 公开 Fork：[OneStepAt4time](https://github.com/OneStepAt4time/zcode-executor)、[AlexCawl](https://github.com/AlexCawl/zcode-executor)、[pcaravello](https://github.com/pcaravello/zcode-executor)、[hezhongtang](https://github.com/hezhongtang/zcode-executor)、[lineCode](https://github.com/lineCode/zcode-executor)。其中后两个默认分支没有领先上游的独有提交；hezhongtang 另有安全审计分支。
- 本计划是基于截至 2026-12-08 的代码和公开资料拟定；实施时重新检查版本与代码，避免照着过期接口开发。
