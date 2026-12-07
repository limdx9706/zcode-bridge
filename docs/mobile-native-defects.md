### # 原生手机远控改造：缺陷账本

模板：

```text
defectId / severity / relatedCases / foundAtSha:
reproductionInitialState / actions / observed / expected:
failureEvidence / classification / rootCause:
changedFiles / fixCommit / rerunCommand / rerunEvidence / closedAt:
```

等级：P0（串账号/设备/会话、丢输入、重复执行、越权、手机打断 Codex 连接）、
P1（无法发送/回答/审批/停止/切设备、Codex 被长等待阻塞、关键页面遮挡）、
P2（违反既定官方视觉/交互标准的非阻断问题）、ENV（环境/外部阻塞，不作为产品缺陷关闭依据）。

---

## 已登记缺陷

### ### DEF-001 · P1 · 维护控制器 sh() 对 capture=false 返回值取方法 → 真实窗口 start 必然失败

- defectId: DEF-001 / severity: P1 / relatedCases: RVT-08 / foundAtSha: 90cae03（2026-12-04 夹具验证发现）
- reproductionInitialState / actions: 用陈旧锁夹具（holderPid=已退出进程、候选未监听）触发
  `candidate-maintain.mjs start` 的接管路径；
- observed: 接管成功、生产容器被停、候选 hub 启动成功（hub.pid 写入）后，start 序列抛
  `Cannot read properties of null (reading 'trim')` → catch 走恢复：候选被杀、生产被复原。
  任何真实窗口的 start 都会在候选启动成功后同样崩溃——独占窗口永远无法建立。
- expected: 候选启动成功后应继续 healthz 检查并宣告窗口就绪。
- failureEvidence: 会话输出（2026-12-04 夹具 3）；生产容器 StartedAt 2026-12-03T21:54:42Z
  即该次自动恢复的 docker start 证据；恢复后业务验证 /v1/sessions 正常（total=156）。
- classification: 产品缺陷（工具代码）；rootCause: `sh()` 包装器对 execFileSync 返回值
  无条件 `.trim()`，而 stdio:'ignore'（capture:false）时 Node 返回 null。
- changedFiles: tools/candidate-maintain.mjs（sh() 只在 capture 时 trim；catch 增记 stack）
  / fixCommit: （本轮提交）/ rerunCommand: 真实窗口 start（见 RVT-08 重验记录）
- 附带发现：runbook 记载锁路径 `.local/mobile-native/<run-id>/maintain-lock-<run-id>.json`
  与实现（`.local/mobile-native/maintain-lock-<run-id>.json`）不一致，runbook 已更正。
- 附带教训（记入台账）：不得对真实工具跑 `start` 当作夹具——接管路径会执行完整真实序列。
  夹具只允许 recover/status 与 productionBefore=exited 的锁。
- closedAt: 61fd76c 修复后，真实窗口 start 成功（见 RVT-08 重验记录）——**已关闭**

### ### DEF-002 · P1 · 看门狗把短命 CLI 当窗口持有者 → 开窗 ~30s 后被自动拆除

- defectId: DEF-002 / severity: P1 / relatedCases: RVT-08 / foundAtSha: 61fd76c（2026-12-04 首次真实开窗发现）
- reproductionInitialState / actions: `candidate-maintain.mjs start` 成功开窗后退出（CLI 短命进程）；
  等待 ~30 秒。
- observed: 看门狗轮询 lock.holderPid（= 已退出的 CLI pid）判 false → 触发 recover：
  候选被杀（maintain-window.json watchdogUsed=true，closedReason=watchdog-or-manual），
  生产容器被恢复。窗口根本无法维持。
- expected: 窗口应保持打开直到 `stop` 或窗口上限；只有 holder 真正失联（非正常退出）才兜底。
- failureEvidence: maintain-window.json（watchdogUsed: true）+ 锁 closedAt 21:56:26（开窗后 16s）。
- classification: 产品缺陷（工具设计）；rootCause: 窗口持有者语义选错——应为长命守护进程，
  而非一次性 CLI 进程。
- changedFiles: tools/candidate-maintain.mjs（spawnKeeper 守护 + 5s 心跳；看门狗改判
  keeperPid+心跳新鲜度；recover 先落 closingAt 防竞态、先杀 keeper；status/keeper-alive 子命令）
- rerunCommand: 修复后重开真实窗口，观察 >60s 窗口仍存活
- closedAt: 2026-12-04 重开窗口 45s 后 keeperAlive=true/heartbeatFresh=true/candidateListening=true
  且生产保持 stopped——**已关闭**

### ### DEF-003 · P1 · broker.wrappedAgentChannel 被 Upstream 当包装函数调用 → 真实上游永远连接失败

- defectId: DEF-003 / severity: P1 / relatedCases: RVT-01 / foundAtSha: 61fd76c（2026-12-04 真实窗口内首次真实上游连接发现）
- reproductionInitialState / actions: 独占窗口内候选 hub 推送凭据后触发上游连接。
- observed: `[upstream] 连接失败（this.channelWrapper is not a function）` 无限重试；
  devices 接口 connected:false、会话列表不可用。
- expected: 上游经 broker 包装通道建立，Codex 数据层与手机网关共享订阅事实。
- failureEvidence: candidate-hub/hub.log（2026-12-04 窗口内连续重试日志）。
- classification: 产品缺陷；rootCause: 接口形状错配——broker.wrappedAgentChannel() 返回
  通道对象 {call,listen}，upstream.mjs #buildServices 却按包装函数
  `channelWrapper(name, raw)` 调用。单元测试未覆盖 server 级装配（只有内存内替身），
  形状错配只在真实对象相遇时爆发（RVT-01 同类问题的第 4 例）。
- changedFiles: hub/upstream.mjs（channelWrapper 按通道对象使用；抽出模块级
  buildAgentServices 供装配测试）+ test/upstream-shape.test.mjs（RVT-01b 装配契约测试：
  真实 broker+真实 ChannelClient/ChannelServer 全链路 echo 到桌面）
- rerunCommand: npm test（45 项）；真实窗口内候选 hub 重启后 devices connected=true
- closedAt: 2026-12-04 修复后真实上游连通（sessions total=156、devices online、desktop=4.1.2）
  ——**已关闭**

### ### DEF-004 · P1 · /v1/devices 只读快照不触发上游连接 → 官方设备入口死锁

- defectId: DEF-004 / severity: P1 / relatedCases: PW-B01 / foundAtSha: 0201c77（2026-12-04 候选重启后）
- observed: hub 重启后上游无人触发 connect（触发点只在 ws-ticket），devices 返回空列表；
  页面必须先看到设备才会走 ws-ticket——列表永远为空，入口死锁。
- expected: 设备列表可用（等待首连，有界）。
- rootCause: 端点职责错配：devices 只读、ticket 才触发连接，两者之间存在无人触发窗口。
- changedFiles: hub/server.mjs（devices 触发 connect 并等待 ≤20s；auth-required 提前退出）
- rerun: 重启后 devices 直接返回在线设备 ——**已关闭**
- closedAt: 2026-12-04（真实设备列表探测重写时保留连接触发语义；候选/真实窗口 devices 入口多轮验证可用）

### ### DEF-005 · P1 · broker 共享订阅快照 resync 缺订阅身份前缀 → 桌面判 notOwned

- defectId: DEF-005 / severity: P1 / relatedCases: RVT-03 / foundAtSha: 0201c77
- observed: 每次页面加入共享订阅，`[broker] 共享订阅快照失败: fault.subscription.notOwned`
  （栈：真实桌面 host resyncOwned）。
- rootCause: 桌面 resync 按 workspacePath/sessionId/connectionId/clientMode 身份校验订阅，
  只发 {subscriptionId, base, forceSnapshot} 不被认领。单测假桌面不校验身份，未拦截。
- changedFiles: hub/subscription-broker.mjs（订阅时保存身份前缀 resyncBase，快照 resync 携带）
  ——**已关闭**（复跑无 notOwned）
- closedAt: 2026-12-04（resyncBase 身份前缀保留于 broker；E06 刷新重订阅快照恢复实证）

### ### DEF-006 · P1 · broker 代持上游帧 tap 取不到桌面帧 → 页面 recoveryFrameTimedOut

- defectId: DEF-006 / severity: P1 / relatedCases: RVT-03、PW-F01 / foundAtSha: 0201c77
- observed: 订阅 ack 正常但上游帧零到达（含 sessions-index/conversation 全部 family）；
  页面进入恢复并报 fault.subscription.recoveryFrameTimedOut；首页只有 RPC 数据可渲染。
- 排查证据链: ①注册顺序先行（仍零帧）→ 排除竞态；②app.asar 反汇编确认桌面 host
  `onDynamicConversationFrame(y){return _a(y).event}` 按参数 workspaceKey 过滤——
  但补上 workspacePath 过滤参数后仍零帧（web-remote-replayable 连接上 broker 代持 tap
  的桌面侧路由仍未打通）。
- rootCause: hub 代持单一帧 tap 依赖对桌面 host 事件路由的逆向假设；官方 wire 语义里
  页面自己以官方形状参数注册 tap（`t.onDynamicConversationFrame(r)`，r 含工作区身份），
  桌面按参数路由。逆向不如让官方客户端形状原样到达桌面（INV-07：hub 不另建状态机）。
- 修复: DEF-007 重构——网关把页面 onDynamic* 监听 1:1 转发上游（页面 arg 原样透传，
  下游预算门控保留）；订阅合并/命令台账/flowState 仍归 broker。hub 单上游（INV-01）
  与"页面退订不释放他人订阅"（INV-03，订阅 RPC 归 broker 托管）不变。
- changedFiles: hub/bridge-gateway.mjs（agentListen 1:1 转发）+ hub/subscription-broker.mjs
  （移除代持帧源/早帧缓冲；保留订阅合并与快照 resync——快照帧由桌面广播给所有 tap）
  + test（监听参数契约测试）
- 验证: 真实窗口复跑，32 个页面下行帧，会话流式回复端到端可见 ——**已关闭**（随 DEF-007）

### ### DEF-007 · P2 · 测试脚本断言选区错误（非产品缺陷，记录以保诚实）

- defectId: DEF-007 / severity: P2（测试缺陷）/ relatedCases: DEV-03 切片 / foundAtSha: 0201c77
- observed: slice2 发送断言用 main 区 innerText，官方聊天页消息流不在 main 选择器内
  → 误报"发送后会话流未出现用户消息"（实际发送与回复均成功）。
- 修复: 断言区改 body innerText（与回复判定一致）。
- 教训: 首次接触官方壳布局时先以 a11y 树定区域，再写断言。

## 环境级限制（不属于产品缺陷，但影响验收表述）
- closedAt: 记录性条目（非产品缺陷，无修复对象）

### ### ENV-01 无 LLM 视觉通道

- foundAtSha: 4a4171a（2026-12-03）
- 现象：主会话与全部可用子代理通道（vision-inspector=individual GLM-5.3-Flash、
  c2v-reviewer=inherit、offpeak GLM-5.3）Read 图片一律返回
  "Media omitted ... model does not support image input"。
- 影响：PW-I 视觉对照、逐屏截图"实际查看"无法用 LLM 视觉完成。
- 处置：本地 OCR 结构化读取（`tools/screenshot-reader.swift` → `bin-derived/screenshot-reader`，
  macOS Vision，输出文本行+几何框+像素采样）作为截图查看方式；OCR+几何+像素可验证
  文本/顺序/截断/颜色值，不能替代审美级判断。涉及"官方视觉对照"的用例结论中
  明确标注 `visualMethod=ocr`；若取得视觉通道，此类用例需真视觉复核后才能改标 PASS。
- 状态：OPEN（环境限制，持续生效）

### ### ENV-02 桌面单窗口架构

- foundAtSha: 4a4171a（2026-12-03）
- 现象：ZCode 桌面无"新建窗口"入口（文件菜单仅 新建任务/打开工作区/关闭窗口），
  Cmd+N 无效；官方 webRemoteControlManager 按 windowId 管理桥但同一时刻只有一个窗口。
- 影响：计划 2.2.1（同机独立 QA 窗口）不可行；真实目标测试全部走 2.2.3 独占切换，
  每个真实窗口都是预声明维护间隔。
- 状态：OPEN（环境事实）

### ### DEF-008 · P1 · zcodeAgentService 包装覆盖破坏 acquireWorkspace 同一性 → CLI/Codex 发送路径失败

- defectId: DEF-008 / severity: P1 / relatedCases: PW-J06（CLI/MCP 兼容）、RVT-01 / foundAtSha: e3b367b（受控夹具联调发现）
- observed: 受控夹具下 CLI send 报 'ZCode official relay workspace identity mismatch'；
  history 报 'Original workspace runtime is unavailable'（fixture 未实现
  getWorkspaceRuntimeIdentity 时）。
- rootCause: FIX-06/07（90cae03）把 environment.services.zcodeAgentService 覆盖为
  broker 包装代理（新 toService 实例）——renderer nativeRequest 的 agent 与
  relay.acquireWorkspace 校验的 protocol.services.zcodeAgentService 不再同一。
  历史 a82c84d 版 environment.services=relay.services（同一实例）→ 这是本轮引入的
  真实桌面回归（真实 CLI 发送路径同样会失败，此前窗口未测 CLI send）。
- 修复: upstream.mjs 环境的 acquireWorkspace 锚定包装实例做同一性校验，底层以
  原版代理委托 relay.acquireWorkspace（官方校验语义保持，broker 拦截保留）。
- rerun: 受控栈 send 复验通过（test/controlled-send.test.mjs，Codex/手机两角色）：
  attach→acquireWorkspace→sendText→ack accepted→detach 全链无 identity mismatch；
  ack 带 result.inputId，回复按 inputId 对账 replied。真实窗口 CLI send 在下一窗口
  随 PW-J06 一并复验（关闭依据=受控复验；真实复验结论记入 PW-J06）。
- closedAt: 2026-12-04（受控复验）
### ### DEF-009 · P2 · 页面断开不释放 broker 订阅引用（refs 只增不减）

- defectId: DEF-009 / severity: P2 / relatedCases: PW-B 组（断线恢复）、RVT-02 / foundAtSha: 本轮真实窗口联调（2026-12-04）
- observed: 候选 hub /v1/admin/observe 中 conversation 订阅 refs 累积 6 个已死页面
  （page-01596081…page-f90bd702，均为 socket-close 后的 term 会话）；上游订阅永不退订。
- rootCause: bridge-gateway.dispose 不通知 broker 摘除该页面的 ownerId 引用；
  unsubscribeImpl 只在页面主动退订时走。共享上游订阅的引用计数泄漏 → 上游
  订阅/帧源常驻。
- 修复: subscription-broker.mjs 增 dropClient(ownerId)（releaseOwnerFromSub 共享
  归零释放逻辑），bridge-gateway.dispose 调用之。
- rerun: npm test 58/58。
- closedAt: 2026-12-04（dropClient 接线后 observe refs 回落；PW-H09 清理验证）

### ### DEF-010 · P1 · 上游队列 drain 无单任务超时（一次挂死=全队列停摆）

- defectId: DEF-010 / severity: P1 / relatedCases: PW-J06（CLI send）、PW-A 组 / foundAtSha: 本轮真实窗口联调（2026-12-04）
- observed: 真实窗口 CLI send 复验中，上游某早期任务永不返回 → #drain 在
  `await job.task()` 上无限阻塞（draining=true），后续 send/history 全部排队
  6 分钟以上无进展；CLI 超时 error 23，history 探针同样挂起。
- rootCause（2026-12-04 更正）: 当时归因为"桌面不回"是**误判**。队列卡死的真因是
  DEF-011（任务内向同一队列重入自锁），本条只是它的症状；"上游 RPC 自身无超时"这层
  风险仍成立，作为纵深防御保留。
- 修复: upstream.mjs #drain 每任务 90s 上限（taskTimeoutMs，构造可配），超时以
  upstream-task-timeout（retryable）拒绝该任务并继续排空；等待模型回复的轮询在队列外，
  不受影响。注意：仅有超时时会出现"调用方已收到失败、内层命令随后迟到送达"——
  该危险由 DEF-011 的重入修复消除（超时后的嵌套调用直接拒绝）。
- rerun: npm test 65/65（含 test/upstream-reentrancy.test.mjs 迟到投递用例）。
- closedAt: 2026-12-04（90s 上限后 G03/G10 队列不再永久停摆；真正的重入根因见 DEF-011）

### ### DEF-011 · P0 · 上游队列重入自锁：任务内再入队同一队列并等待（Codex/手机 HTTP send 全部挂死）

- defectId: DEF-011 / severity: P0 / relatedCases: PW-J06（CLI/MCP 兼容）、PW-G02/G04/G10、RVT-04 / foundAtSha: 800de84（受控栈 send 复验定位；引入于 e3b367b S2）
- observed: 受控栈 `POST /v1/sessions/:id/send`：命令到达桌面（commands 含 sendText）但
  ack 90s 不回，最终 upstream-task-timeout；真实窗口 CLI send error 23、history 探针同样
  挂起；/v1/admin/observe 显示 draining=true、队列里多出一条 phone 级任务、台账 pending=1。
  全量测试耗时由 11s 变为 91s（套件内也有用例在等 90s 超时）。
- rootCause: `callFor()`（Codex CLI/MCP 的 send/create、probe respond，以及手机 HTTP send）
  把整段业务包成外层任务进 `Upstream` 队列；任务内 renderer nativeRequest →
  `broker.sendCommand` → 注入的 `enqueue` → **再次 `Upstream.call()` 入同一队列并 await**。
  此时 `#drain` 正卡在外层任务上（draining=true），对内层入队直接 return——外层等内层、
  内层等外层让出执行位 → 自锁。S2 的受控测试用替身 enqueue（直接执行）验证继承判定，
  没有覆盖"真实 Upstream + broker 组合"，所以 57/57 全绿而真实装配即死锁（与 DEF-003
  同类教训：替身掩盖装配形状）。
- 危害: ① Codex 通道 send/create 自 S2 起全部不可用；② 仅有超时兜底时，外层被报失败后
  drain 继续，**内层命令这才送达桌面**——调用方被告知 timeout（且 retryable），命令却迟到
  执行，重试即重复发送。
- 修复（hub/upstream.mjs）: `AsyncLocalStorage` 标记执行槽上下文。`call()` 遇
  active 上下文 → **内联执行**（同一工作单元，沿用外层优先级与同一代 environment，嵌套
  调用不会被无关任务插队也不降级）；遇 timedOut 上下文 → 直接拒绝（杜绝迟到投递）；
  settled（外层已结束的游离 continuation）或无上下文 → 正常入队。broker 的
  enqueue 注入保留给非重入调用方（手机网关命令面）与单测。
- 回归: test/upstream-reentrancy.test.mjs（4 条：重入内联/不降级/超时后拒绝迟到投递/
  游离 continuation 正常入队——修复前 3 条真实失败）；test/controlled-send.test.mjs
  （3 条：Codex 角色、手机角色、并发双发——有界时间内 accepted、恰好送达一次、
  按 inputId 对账 replied、队列与台账归零）。npm test 65/65 连跑三轮稳定，耗时回到 ~19s。
- 遗留核对: 修复前的真实窗口里那条"DEF008复验"消息可能已在超时后迟到送达 QA 会话
  sess_04ee4bd2（指定 QA 对象内，不影响用户数据）——下一真实窗口读 history 核实并记入
  PW-J08 清理。生产容器不受影响（证据：`docker exec zcode-bridge-hub ls hub` 仅
  server.mjs/upstream.mjs/web-dist，为 a82c84d 时期形态，未部署 90cae03 之后的任何改动）；
  DEV-18 部署的构建必须含本修复。
- closedAt: 2026-12-04

### ### DEF-012 · P1 · hub 不代理 platform 方法：页面依赖桌面平台能力（MCP 配置读取等）的入口静默失效

- defectId: DEF-012 / severity: P1 / relatedCases: PW-J04/J05（设置/更多菜单入口）、DEV-11 / foundAtSha: 61e609e（受控栈官方页面联调，开发调试包 console 实证）
- observed: 页面挂载即调用平台方法，hub 的 ws2-service 对一切 `platform-request` 回
  `hub does not proxy platform methods yet`；console：`[mcpStore] loadMcpFromUserDirectory failed`。
  附件创建（createTempTextAttachment）、远程目标列举（Docker/WSL/SSH）、MCP 配置读写/迁移同样不可用。
- rootCause: DEV-03 切片范围只接了 bootstrap/workspace-list/bridge-open/rpc-frame，平台方法留了
  占位拒绝；hub 侧没有桌面 main 进程，未把请求转发给真实桌面执行。
- 修复: platform-request 按官方 8 方法封闭白名单
  （packages/shared/src/web-remote-control.ts WebRemoteControlPlatformMethodArgsMap）原样转发桌面：
  protocol.mjs 暴露 appRequest（与 bootstrap 共用请求台账与超时）→ upstream.appRequest →
  ws2-service 转发并回传；页面 requestId 不出 hub、桌面失败/超时/响应方法不符/断线均如实回
  success:false。hub 不自行实现任何平台方法；白名单外一律 `platform method not allowed`。
- 回归: test/ws2-platform.test.mjs（5 条：白名单=官方 8 键、白名单外拒绝且不触达上游、原样转发与
  requestId 隔离、四类失败回传、受控栈端到端）；npm test 70/70。
- closedAt: 2026-12-04（受控+单测；真实桌面执行结果随 PW-J04/J05 复验）

### ### DEF-013 · P2 · 白名单外通道以 "Unknown channel" 拒绝：原因不可断言且每次页面挂载刷 stderr

- defectId: DEF-013 / severity: P2 / relatedCases: DEV-11（一致的能力声明）/ foundAtSha: 61e609e
- observed: 官方首页挂载会请求 `marketing-touch`（官方 web-remote-replayable 策略不暴露该通道）；
  网关未注册该通道 → ChannelServer 回 "Unknown channel" 并打 stderr，每次挂载一条。
- rootCause: 网关只注册白名单通道，未对"已知但不暴露"的通道给出显式拒绝。
- 修复: bridge-gateway 为白名单外的已知通道注册处理器，统一抛
  `feature_disabled: <channel>.<method> is not exposed to mobile`（与既有方法级收口同语义），无日志噪音。
- 回归: test/bridge-gateway.test.mjs RVT-07 断言更新为必须以明确 feature_disabled（kind/name/文案）拒绝。
- closedAt: 2026-12-04

### ### DEF-014 · P2(测试环境) · 【已更正：非产品缺陷】C07 长列表行点击无反应 = 项目工作区不在可开桥列表

- defectId: DEF-014 / severity: P2(测试夹具配置) / relatedCases: PW-C07 / foundAtSha: 8a34a5c
- observed: PW-C07 的"长列表项目"工作区为 /tmp/proj-long，未包含在夹具桌面的可开桥本地工作区
  列表（默认 /tmp/fixture-workspace + /tmp/fixture-project-b）→ 点击任务行开桥被 hub 拒绝
  （workspace-closed），页面按官方语义保持首页且无报错。曾误判为"展开后行点击失效/壳层锁死"。
- 取证（test/pw/debug/probe-c06-c07.mjs）：命中链无 inert/遮罩；第 1 轮展开即失效（与展开轮数无关）；
  逐轮点各末行全部无效——指向环境而非交互层。
- rootCause: 测试夹具配置缺陷（overrides.projects 的 roots 与桌面 workspaces 不一致）。
- 修复: C07 stackOptions 显式声明 workspaces（proj-empty/proj-long）。
- 状态: CLOSED（2026-12-04；夹具修正后 C07 重跑通过）

### ### OBS-01 · 观察项 · pending 交互出现触发页面自动 stop，其后 resolve 提交走慢路径（~30s）

- observed: PW-G10 受控栈下，会话 pending 交互出现时页面自动发送 stop 命令（broker 日志实证
  `type=stop pending=true`）；此后点击选项提交 resolveInteraction，命令继承 Codex 优先级入队
  （inherited=true 实证）但 fixture 端 ~30s 后才收到。E01（无自动 stop 的同款卡片）resolve 秒级到达。
- 分析: stop 后会话 phase 变为 interrupted/idle，页面提交 resolve 走了与活跃回合不同的慢路径
  （疑似等待回合停止确认/快照对账）。hub 队列无阻塞（resolve p0 已在队首，stop 已实现 accepted 快速返回）。
- 影响: 真实桌面上用户在 pending 出现后回答的延迟可能被拉长到 ~30s（若桌面同样自动 stop）。
- 处置: 记录观察；PW-G10 断言以"继承标记+最终 dispatch"为准（60s 上限），延迟数值单独观察。
  若真实桌面复现且影响体验，属官方 UI 行为——如实记录不阻断交付。
- status: OPEN（观察项，非阻断）

### ### DEF-015 · P2 · 页面 reload 重进同一会话偶现空白会话视图（快照数据已到但未渲染）

- defectId: DEF-015 / severity: P2 / relatedCases: PW-H02（销毁重建恢复） / foundAtSha: 9579b11
- observed: PW-H02 三轮 reload→重进同一任务，会话页空白（无消息、无错误边界、无 pageerror/console error）；
  同期 Codex history 对账含全部消息（数据层无损）；内存复现测试（store 层）重订阅快照带增量行完全正常。
- reproduction: 会话打开→推增量 A/B→开第二个 tab→关闭→reload→重进任务 → 空白。多轮 reload 重试均复现。
- 分析: 快照数据完整（store 层与 history 双重实证），页面未渲染。候选：keep-warm 复用条目的
  store 与新订阅的 activate 竞态；或页面 reload 后 ZCodeIntlProvider/context 重建顺序问题。
  非阻断主流程（重进其他任务/再刷新可恢复——E05/C03 场景正常）。
- status: OPEN（登记待修；H02 断言调整为"数据层恢复 + 页面空白已知问题"）

### ### DEF-016 · P1 · 多设备账号设备列表只显示一台（登记制 vs 官方账号级）——已修复闭环

- defectId: DEF-016 / severity: P1 / relatedCases: PW-B 组 + DEV-04 / foundAtSha: 6ce40ef（用户生产报告，2026-12-06）
- observed: 用户账号下多台桌面在登录（生产实证：同一 jwt 问官方中继 /api/v1/remote/device 返回
  6 行、3 个 mid、2 台在线），但手机页"选择电脑"只见 1 台（jylbnq89）。
- rootCause: 官方语义是账号级——页面拿账号 jwt 同源查中继得"账号下全部配对设备"；
  我们 /v1/devices 只列 target-store 登记目标（登记制），新配对设备不会自动可见。
- fix (a50786d):
  1) listDevices 账号级合并——逐目标探测（保 DEV-04 夹具语义）∪ 默认 jwt 账号级探测
     （补官方语义），按 mid 分组（官方 DeviceGroup），在线行优先作 device_sid，
     名称权威序不变（relay 行名 > 登记名 > mid 短码）；
  2) /v1/ws-ticket 未登记但账号内可查的设备按需自动登记（合成官方形状 link，绝不落
     默认目标；账号外仍 404=INV-02 保持）；
  3) fixture extraDeviceRows 扩展点 + multi-target 行为测试（账号级列表/自动登记/
     账号外拒绝/默认目标不变）。
- verified (生产, 2026-12-06):
  - API：/v1/devices 4 组设备（原 1 组），2 在线；
  - 浏览器（tools/prod-browser-check.mjs 实拍 a11y/按钮清单）：页面可见
    "设备 f792332f 在线 / jylbnq89 / 设备 273c55d8 离线 / 设备 4642f753 离线"；
  - 第二台在线设备端到端：ws-ticket → 自动登记 ref
    `zai_cn:设备 f792332f::f792332f-09da-…::d_MGem…` → 上游已连接
    （hub 日志 `desktop=4.1.2，bridge=D:\AI`——Windows 桌面）。
  - npm test 76/76（新增 1 条）。
- status: FIXED（生产已部署）

### ### DEF-017 · P1 · 置顶「定时任务」行点击无反应——已修复闭环

- defectId: DEF-017 / severity: P1 / foundAtSha: 6ce40ef
- observed: 首页「已置顶」区的定时任务行（如「1104肥鱼运营」）点击后页面零导航零提示。
- rootCause（CDP 帧级抓包实证，tools/prod-pinned-row-trace.mjs）：
  页面点击后发出 workspace-bridge-open（带 taskId + workspaceKey=/Users/…/.zcode/workspace/default），
  hub 因该工作区不在 bootstrap 上报列表而回 workspace-bridge-error reason=workspace-closed，
  页面静默忽略错误停在首页。
  官方语义（desktop/src/main/webRemoteControlManager.ts buildWorkspaceBridge）：
  带 taskId/taskHostId/project 的开桥=任务导航 intent，走 prepareProjectWorkspace
  按需把工作区挂进窗口，不要求预在列表；"不在当前桌面窗口"拒绝只针对无 intent 裸路径。
- fix (5065b21): hub/ws2-service.mjs 开桥校验——本地 scope + 导航 intent（taskId/taskHostId/
  project）时放行；无 intent 裸路径、远程 scope（workspaceIdentity/remoteSessionId）、
  跨目标隔离三处拒绝语义保留。ws2-service 测试覆盖 intent 放行 + 无 intent 仍拒。
- verified (生产, 2026-12-07):
  - 抓包重测（tools/prod-pinned-row-trace.mjs）：146ms open → 174ms 旧桥
    superseded-by-new-open（官方顶替语义）→ 178ms ready；页面进入「任务会话」
    （heading 1104肥鱼运营 + composer + 全量历史消息/报告/文件链接渲染）；
  - 可用性观察（tools/prod-pinned-row-check.mjs，20s）：会话 2.2s 打开，attach 12s 可用，
    消息区 57 节点渲染；发送键 disabled 为页面自身判断（上下文已用 360,229/500,000=72%、
    历史 automation run 状态），与官方同一构建行为一致。
  - npm test 76/76。
- status: FIXED（生产已部署 5065b21）

### ### DEF-018 · P2 · 页面归档/置顶/建工作区请求被 hub 静默丢弃——已修复闭环

- defectId: DEF-018 / severity: P2 / foundAtSha: 8459155（用户要求归档历次测试会话时发现）
- observed: hub 对 task-archive-request / task-pin-request / workspace-create-request
  落在 `log('unrouted payload type')` 静默丢弃——手机页面归档按钮无响应；
  批量归档测试会话也没有可用通道。
- rootCause: 官方桌面支持这三类 action（desktop webRemoteControlActionRequests.ts
  respondToActionRequest → Renderer 执行 → `<kind>-response`），页面按官方形状发请求，
  hub 未实现透传分支。
- fix (f9e6422):
  1) ws2-service：三类 action 请求原样转发桌面（页面 requestId 不出 hub，
     protocol 生成上游 id；回执回填页面 id 与 taskId；桌面 success:false 原样透出）；
  2) server：POST /v1/admin/task-archive 批量归档端点（逐条回执，上限 200，支持 ?target）；
  3) fixture 桌面：task-archive/pin 处理 + actionRequests 观测；
  4) 测试：转发/回填/桌面拒绝/置顶同通道（ws2-service 测试新增 1 条）。
- verified (生产, 2026-12-07):
  - 批量归档 22 条测试会话，全部 success:true / archived:true，列表对账 22/22：
    远控 QA 10 条（AskUserQuestion 测试 ×2、QA 确认收到系列 ×7、远控终端通道测试 ×1）
    + MCP 互通测试 2 条（ZCode MCP 连通性 / MCP AKE stdio）+ 工具链测试 10 条
    （测试交互视图插件 / computer-use skill ×1 / 电脑控制插件 ×4 / tewst / test / glm / 你好）；
  - 误伤检查：主会话 sess_c93f6c07、监督会话 sess_378d28d9、1104肥鱼运营、
    两个远控实施会话、MCP 测试会话全部 archived:false 未动；
  - npm test 77/77。
- status: FIXED（生产已部署 f9e6422）
