# R29-0 设计说明：手机排队派发可靠性（0.11.0）

范围：hub 排队输入（deferred）从登记到结算的全链路——桌面 clientId 绑定规则的依据、派发重试与对账、永久失败的可见性与重发。版本基线 0.11.0。

## 1. 桌面 clientId 绑定规则（4.2.0 源码依据）

本机 App（4.2.0，`/Applications/ZCode.app/Contents/Resources/app.asar`）`zcodeAgentConnectionScope` 的原文逻辑：

```js
async initializeConversationV4(te) {
  if (N(), !u) throw new Error("fault.connection.helloRequired");   // 必须先 hello
  const ve = vI.parse(te);
  if (p !== null && p !== ve.clientId) throw new Error("fault.connection.clientChanged"); // 换绑拒绝
  p = ve.clientId, …                                                // 首次 initialize 绑定连接
},
async sendConversationCommandV4(te) {
  if (N(), Xke(te.envelope)) throw new Error("fault.command.extensionSourceUntrusted");
  if (n === "terminal-client" && (W(), te.envelope.clientId !== p))
    throw new Error("fault.command.clientMismatch");                // terminal-client 强制同 clientId
  return e.sendConversationCommandV4(gn(te, x(te)));
},
```

要点：

- **绑定单位是连接**（connection scope，字段 `p`），不是进程也不是会话。每条连接在自己的首次 `initializeConversationV4` 上绑定 clientId；同连接换绑不同值 → `fault.connection.clientChanged`；未 hello 先 initialize → `fault.connection.helloRequired`。
- **terminal-client 角色的连接**（hub 上游就是这一种）上，每条 `sendConversationCommandV4` 的 `envelope.clientId` 必须等于绑定值，否则抛 RPC fault `fault.command.clientMismatch`——是异常，不是 failed ack。
- 桌面在这层**不按 commandId 去重**：同一 commandId 重发两次会各自进入处理。防重复执行必须由发送方（hub）在重试前对账。
- `queryConversationCommandsV4` 带 `clock` 的调用直达桌面底层命令台账（桌面记录每条命令的受理回执，是「回执在传输层丢失时」的唯一权威）；不带 clock 的调用在 hub 被本地台账消纳。

## 2. 派发路径与 clientId

hub 上游连接由 vendored 官方握手用自己的稳定 clientId（`client-<uuid>`，进程内模块缓存）初始化。桌面排队输入的派发统一走目标会话自己的 broker `sendCommand`/`submitDirect`：envelope.clientId 重写为上游绑定值，命令台账在提交时登记 pending、回执后结算。页面的原始 clientId 只保留在台账来源里，不进 envelope——这是消息必达的第一道保证。

## 3. 重试与对账（瞬时失败）

派发结果按错误分类：

- **瞬时**（运行时未就绪、上游重连中、超时、`send-not-accepted` 等，含 `/unavailable$/`、`/timeout$/`、`/^upstream/` 形态）：句柄留在队列，按指数退避重试（2s 起、×2 递增、30s 封顶），预算内持续到会话空闲或句柄过期（stale 判定沿用 waitMaxBudgetMs）。
- **永久**（桌面 ack `rejected`、参数/会话不存在类错误）：句柄立即转 `failed` 终态（见 §4），不再重试。

**重试前对账**（只对 `_deferAttempts > 0` 的句柄），按权威度递减：

1. **桌面命令台账直查**（`broker.desktopCommandStatus`，clock 形态绕过 hub 本地台账）：`accepted` → 已受理，直接归位（`input_id` 改写为桌面登记的 `inputId`，等待引擎按消息级 sourceCommandId 对账），**不重发**——回执丢失场景的重复执行由此杜绝。
2. **桌面队列核对**：队列里已有该 commandId 的条目 → 已受理待发，按 `delivery: queue` 归位，不重发。
3. **会话消息流核对**：已有该 commandId 的输入行 → 归位，不重发（旧桌面兜底）。

三处都未命中才真正重发；重发沿用登记时的 commandId 与完整 payload（attachments/context_refs/modelSelection 逐字段保留，仅 `requestedDelivery` 改为 `startNow`）。同一会话多个排队输入严格串行（前一句柄结算后才发下一个）。

## 4. 永久失败的可见性

- 句柄终态 `failed`，保留完整 `deferred_text` 与 `deferred_command`（可原样重发），记录 `failed_at` 与 `last_error {code, reason_code, message}`。
- 页面命令台账（`queryConversationCommandsV4` 本地回答）登记 `{status:'failed', reasonCode, delivery:'hub-deferred'}`——页面/调用方能查到失败原因；瞬时重试期间台账回到 pending（页面读到 unknown 直到结算）。
- Hub 队列浮层保留 failed 项：显示原因（`hub-queue-failure`）+「重新发送」按钮（`hub-queue-resend`）；取消失败项 = 从浮层移除（`dismissed`，事实终态保持 failed，不二次改写）。
- 等待句柄 `failed` 终态带原因；消息不再无影无踪。

## 5. 重新发送

`requeueDeferred`：仅 `failed` + `deferred` + 正文/命令完整保留的句柄可重发；归位为 `working`、清 `last_error`/`failed_at`、立即参与派发。重发保留尝试计数，对账语义不变（同一 commandId，桌面台账命中即归位不重发）。入口：REST `POST /v1/hub-queue/resend` 与 WS2 `hub-queue-resend-request`，目标/角色/会话隔离与取消一致（`operation-not-requeueable` / `operation-not-owned` / `role-mismatch`）。

## 6. 夹具如何建模这条规则

- 夹具 agent 校验连接绑定：`initializeConversationV4` 按 `state.boundClientId` 绑定（换值抛 `fault.connection.clientChanged`）；`sendConversationCommandV4` 校验 `envelope.clientId === state.boundClientId`（不符抛 `fault.command.clientMismatch`）。绑定单位是连接：夹具服务面每次重建（`workspace-bridge-open` 开新桥）即重置绑定，重启后的 hub 进程用自己的 clientId 重新握手是合法的。
- 夹具维护桌面命令台账 `state.commandLedger`（commandId → 受理回执），实现 `queryConversationCommandsV4`（clock 调用同样到达）：**受理决定时即登记**——回执是否送达客户端不影响桌面自己的记录。这使「ack 在传输层丢失」可用 `dropAckForCommandIds` 注入并通过对账收敛。
- 注入开关：`failNextSendWithRuntimeUnavailable`（受理失败，不入台账不入会话）、`dropAckForCommandIds`（受理+执行+台账登记，ack 丢失）、`rejectSendTexts`（确定性拒绝）。

## 7. 测试与证据

`test/r29-deferred-reliability.test.mjs`（5 条，全部通过）：

1. 引擎：退避重排（2s 起 ×2 递增 30s 封顶）；失败项保留完整命令进失败列表；取消失败项 = 移除。
2. 引擎：重新发送把 failed 归位为可派发；working/无正文不可重发；尝试计数保留。
3. 端到端：WS2 排队（附件+context_refs）→ 首次派发被运行时拒绝（不入台账不入会话、句柄仍在队列）→ 退避重试 → 逐字段送达且只执行一次、clientId 为上游绑定值、台账随派发结算 accepted。
4. 端到端：ack 在传输层丢失 → 重试前按桌面台账对账归位（hub 日志 `reconciled-accepted`）、只执行一次、等待照常完成、台账可见桌面受理。
5. 端到端：永久拒绝 → 列表 failed 项带原因、会话无该输入 → WS2 重新发送成功且只执行一次；取消失败项 = 移除。

受影响面回归：hub-deferred-queue / ws2-service / bridge-gateway / r28-deferred-race / r28-direct-queue / controlled-send / goal + 本文件 = 47/47 通过。

## 8. 页面（hub/web-dist）

`api.ts` 增加 `hubQueueResend`；`HubQueueItem` 增加 `failed_at`/`last_error`。`HubQueuePanel`：failed 项显示「发送失败」+ 原因 + 重新发送按钮；条目带 `data-state`。页面产物按 web/build-web.sh 重建后与 build-info.json 一起提交。
