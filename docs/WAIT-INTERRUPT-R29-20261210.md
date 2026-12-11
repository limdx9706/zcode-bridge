# R29-1 设计说明：等待引擎的订阅驱动终态（0.11.0）

范围：`zcode_wait` 对「后台运行时异常退出」的识别。故障签名（生产实测）：杀掉 zcode-runtime-host 后桌面横幅「后台运行时异常退出。正在运行的任务和子代理已中断。」、快照 `phase=completedInterrupted`，但末条助手行 `completed` 一直为 null → 静默戳永不稳定 → 等待引擎永远 working。本设计把终态检测改为订阅事件驱动，权威会话状态（phase / control / pendingInteractions / activeWorks）不依赖「末条助手行已完成」即可到达引擎。版本基线 0.11.0。

## 1. 事件源（源码证据）

**运行时退出是 V4 listen 事件，不是会话快照字段。** 本机 App（4.2.0，app.asar）桌面 host：

```js
reportRuntimeExited(e, r)   // → runtimeExitedEmitter.fire({ ...o.workspace, workspaceKey,
                            //     runtimeIdentity, exitCode: r.code, signal: r.signal,
                            //     cause?, exitedAt: r.endedAt })
```

页面侧消费（web bundle 内原文）：

```js
t.onAgentRuntimeExited?.(e => { e.workspaceKey === i && r(e) })
```

横幅组件 `data-testid="agent-runtime-exit-banner"`、`data-exit-cause={e.cause ?? 'unknown'}`（i18n `chat.runtimeExit.generic` / `chat.runtimeExit.outOfMemory`，cause `native_out_of_memory`）。`workspaceKey ≈ workspacePath`（夹具 `getWorkspaceRuntimeIdentity` 返回 `workspaceKey: workspacePath` 同构）。**listen 不带过滤参数，消费方按 payload.workspaceKey 自过滤**——每条上游连接一条监听即可覆盖该工作区全部会话。

伴随快照变化：运行中会话在运行时退出后 `control.phase` 转 `completedInterrupted`、`activeWorks` 清空（生产实测与夹具 `setPhase` 建模一致）。

## 2. 两条订阅链（hub / direct）

权威状态与唤醒都来自会话订阅，两条传输各自复用已有基础设施：

- **hub**：`hub/subscription-broker.mjs` 的会话托管订阅（`subscribeConversationV4` + `onDynamicConversationFrame` 帧源）。等待引擎成为 broker 的**内部消费者**（ownerId `wait:<uuid>`），与手机页面、Codex 数据层共享同一条上游订阅（broker refs 引用计数，桌面 remember() 约束下同 topic 恒一条上游订阅）。broker 新增：
  - `conversationFeed({sessionId, workspacePath})` → 轻量投影观察者：维护 `{view, revision, lastFrameAt, lastRuntimeExit, subState}`，提供 `healthy()` / `waitForChange({signal, timeoutMs})` / `view()` / `lastRuntimeExit()` / `dispose()`。帧处理：`snapshot` 权威替换；`deltas` 里 `state.updated` 按顶层字段整体替换（官方语义，不深合并）、`row.appended` 只推进活跃信号（正文仍由结算时 readHistory 取）。
  - `onRuntimeExit(handler)`：每条上游连接一条 `agentChannel().listen('onAgentRuntimeExited', handler)`（引用计数），上游换代（`resetForGeneration`）时重挂。
  - 订阅建立前需要会话的 workspacePath（DEF-006b：帧源 listen 参数必须带工作区过滤，否则桌面不推帧）——feed 建立时经目标上游 `target` RPC 解析一次并缓存。
- **direct**：vendored 官方运行时（`zcode-official/runtime.mjs`）已有 `acquireWorkspace({workspacePath}, agent)` → `SessionDataLayer`（官方订阅型会话投影层；`lib/terminal.mjs:16` 已接线进 environment）。`layer.acquire(sessionId).store` 暴露 `getState()` / `subscribe(fn)`；运行时退出事件同源：`environment.services.zcodeAgentService.onAgentRuntimeExited(handler)`（ProxyChannel 事件透传）。direct 等待期间持租约（keep-warm 30s），等待结束 `release()`。

## 3. 引擎状态机

`readers` 契约新增可选成员（`lib/execution-wait.mjs` 头注同步）：

```
feed(op) -> null | {
  healthy(): boolean,                       // 订阅已建立且未处于恢复失败
  view(): 权威视图（inspect 同形状，零 RPC），
  lastRuntimeExit(): {workspaceKey, exitCode, cause, exitedAt} | null,
  waitForChange({signal, timeoutMs}) -> void, // 帧到达 / 运行时退出 / 超时即返回
}
```

驱动循环在 feed 健康时走**事件驱动分支**，否则维持既有轮询分支（订阅建立期、恢复期沿用）：

1. **门控先于等待**（零 RPC）：每轮醒来先评权威视图——`running && 无 pending 交互 && 无近期运行时退出 && 相位未终态化` → 挂等下一帧（`feed.waitForChange({timeoutMs: min(剩余预算, feedChunkMs=5s)})`）后回循环顶重估。静默活任务不产生帧 → 不唤醒 → **零 hub→桌面读取**；投影早已收口（快照订阅时就是终态）或投影未就绪（view=null）→ 门控立刻放行对账，绝不为一个不会再来的帧烧预算。运行中插话/排队等既有 blocked 判定所需的字段（activeWorks.sourceCommandId、queue）都在视图里。
2. **对账结算**（门控放行后，一轮）：`readHistory` 一次 → 既有 sliceFresh / 边界 / 归属 / rowsSignature 复核 → `classify()` 结算。`classify` 的 `readState` 由 feed 视图供（`verdict_source='subscription'`），不占 RPC。rowsSignature 不一致（末尾还有归属未定行）或上轮对账未落定 → `settleCooldownUntil` 冷却到点或有新帧再结算，不热循环连读。
3. **中断归属（两级）**：退出事件（`lastRuntimeExit().exitedAt ≥ 句柄回合起点`）先落账（每轮看到即记），事件与相位增量分帧到达时相位几乎恒先到——结算前让一个 ≤300ms 的**归属拍**等事件补全 `exitCode/cause`；拍按 episode 重置（见到 `running=true` 即清零），上一轮中断的陈旧相位不消耗本轮的等待拍。事件缺席时按**相位归属**兜底：`phase=completedInterrupted` 且本回合见过活相位（`activeWorks` 非空过，排除上episode残留把未起跑的新输入误判）→ 同样记 `last_error.code='runtime-interrupted'`（`cause='session-interrupted'`、`exitCode` 缺省）→ 按 `cancelled` 结算；事件到达的归属带事件里的 `exitCode/cause`。两者 result 都带中断时点前的最后输出（该轮 readHistory 取得）。用户主动 Stop 在相位上与运行时退出同形（completedInterrupted），相位归属统一按 runtime-interrupted/cause=session-interrupted 记账——`cause` 字段区分事件归属与相位归属。
4. **空证据不结算**：桌面先 ack、回合行后落库（夹具实测 ~120ms）——紧随发送的等待首轮对账可能拿不到本输入的任何行。输入行从未见过（`input_created` 为空）且切片为空 → 不按「空闲相位+无新行」结算 completed，等行出现后按回合证据结算；绝不把发送竞态伪造成完成。
5. **静默防误判**：feed 健康期间，sweeper 的 no-progress 指纹纳入 feed 活跃计数（每帧递增），且门控挂等推进刷新 `_lastProgressAt`——订阅存活本身就是进展信号，10 分钟静默活任务不会被 `no-progress` 判收。
6. **最终读取节奏与退出结算（0.11.5）**：对账结算后按 `waiting_on` 设冷却——`background/queue` 用 `backgroundPollMs`（15 秒），`deferred` 取 `min(pollDelay, 5s)`，回到回合内恢复原节奏；冷却期内 `status().frames` 增长即放行读取。订阅等待与轮询都接退出看门：退出事件一到即放弃在途读取，退出后 `readHistory` 用 `ZCODE_WAIT_EXIT_READ_MS`（默认 3 秒）短上限；在途与否只认退出前观察，回执 `last_error.works` 列出被中断工作，`settle_path=history|projection|exit-event`，读取超时或失败附 `result_partial=true`。受控栈退出事件到返回 43–70ms。

## 4. 断连恢复（有界）

- feed 不健康（订阅未建立 / 上游换代 / 帧源断开）→ 引擎回落轮询分支，同时 feed 在后台重订阅（broker 既有首订/共享加入/resync 恢复语义）。**建立过又失联**的 feed（`feedEverLive`）有恢复宽限窗（`feedRecoveryMaxMs=30s`），期间轮询分支保证推进不中断；从未建立成功的 feed 不占恢复窗——轮询分支持续推进，订阅成功即切入事件分支。
- 恢复窗超时仍不可恢复（上游失联、notOwned 循环）→ 句柄转 `unknown` + `unknown_reason='state-unconfirmed'`（附 `state_unconfirmed_detail`：失联时刻与重试次数），**绝不伪造成 completed**。句柄保留可续等：再次 wait 时 feed 重建成功即恢复事件驱动。
- hub 重启：句柄已落盘（P3），重启后 sweeper/waiter 以轮询分支驱动，feed 惰性重建（重新解析 workspacePath + 重新订阅），成功后回到事件驱动——延续语义不变。

订阅观察者的在用租约、闲置回收条件、失效句柄语义与运行时换代后的订阅重建，最终口径见 **docs/WAIT-SUBSCRIPTION-LEASE-R30-20261211.md**（0.11.4：在用计数、`ZCODE_WAIT_FEED_IDLE_MS` 可注入阈值、`pendingRebuild` 重订）。

## 5. 与既有结算语义的关系

- **R18 结算不变式不动**：completed = 回合结束且无在途工作；归属按 sourceCommandId；后台工作（子代理/Goal/后台 shell）继续 hold；插话（R24）、排队输入（R25-B）、hub 延迟输入（R25-D）判定全部沿用，只是数据源从 attach→detail RPC 换成订阅视图（同 schema 同映射，`inspectViewOf` 单一实现，`session-service.inspect` 同步改为复用）。
- **R21/R14 语义不变**：多 waiter 仍合并到同一驱动；feed 观察者按（目标, 会话）共享，引用计数到零才退订。
- **direct 等待不占独占执行位**：feed 模式下 readState 不再 attach→detail→detach（不进统一队列临界区）；readHistory 仅结算时一次。
- **与 R29-5 的分工**：订阅健康=hub 信任的前提。上游「静默假死」（连接在、帧不再来）的发现属于 R29-5（上游状态与主动重连）——上游判死后 feed 转不健康 → 恢复分支接管，有界读取恢复。R29-1 不在事件分支里做保活读取。

## 6. 夹具建模

- agent 通道 `listen` 支持 `onAgentRuntimeExited`（Emitter 事件）；新注入开关 `state.exitRuntime(workspaceKey, {exitCode, signal, cause})`：触发事件并把该工作区运行中的会话置 `completedInterrupted`（emit control 增量帧），复刻生产故障签名。
- 上游动作计数器 `state.actionCounts`（history/attach/detail/inspect）：零轮询证据直接读夹具计数。
- 夹具已有帧模型（`emitSnapshot` / `updateState` / `setPhase` / `appendRows`）即 feed 投影的输入，无需新增帧形态。

## 7. 测试与验收映射

受控夹具覆盖验收 1–5（`test/r29-wait-interrupt.test.mjs`）：

| 验收 | 用例 | 断言 |
|---|---|---|
| 1 中断→终态 ≤15s | 静默运行中任务 + `exitRuntime` | cancelled 终态 + `last_error.code=runtime-interrupted` + result 末条输出；事件到终态 < 15s |
| 2 静默活任务不误判 | 运行中任务静默（无帧）跨多个 chunk | 全程 `actionCounts.history/detail=0`，句柄保持 working；回合完成帧到达后正常结算 |
| 3 中断后新任务各自归属 | 中断(137)→结算→再发送→再中断(143)→再发送（正常完成） | 旧句柄 cancelled 终态不被新事件改写（exitCode 恒 137）；新句柄 cancelled 带自己的退出事件（exitCode 143）；中断后的新任务正常 completed 带结果文本 |
| 4 hub 重启续等 | 等待中重启受控 hub（同 dataDir） | 新进程接管句柄，feed 重建，最终 completed |
| 5 共享订阅 | 同会话 5 个 waiter + 手机页面 WS2 订阅 | 夹具 `subscriptionIdBySession` 恰 1 条上游订阅；静默窗零读取 |

direct（验收 6）走夹具直连环境验证 1/2 同口径；真实桌面故障注入（杀 runtime host）由用户经 `--device` 执行。

## 8. 涉及文件

`hub/subscription-broker.mjs`（feed 观察者 + 运行时退出监听，引用计数到零才释放上游 listen）、`hub/hub-wait-engine.mjs`（readersFor 接线 feed + readState 订阅优先，句柄按目标\0会话缓存、闲置 60s 由 sweeper 释放）、`lib/execution-wait.mjs`（事件驱动门控分支 + 两级中断归属 + 空证据不结算 + no-progress 豁免）、`lib/bridge.mjs`（direct readers 接线 SessionDataLayer；官方 store 顶层是订阅状态机，会话投影在 `snapshot` 字段下，喂给共用映射前先解包）、`lib/session-service.mjs`（抽出 `inspectViewOf` 共用映射 + `inspectOnly` 有界读取）、`test/fixtures/fixture-services.mjs`（runtime-exit 事件 + 计数器 + 任务台账落共享 state——channelsFactory 按 WS 连接各建夹具实例，闭包局部台账会让跨连接的置相位/出快照落在不同实例上）、`test/r29-wait-interrupt.test.mjs`（新增）、`test/controlled-wait-slowdetail.test.mjs`（verdict_source 契约对齐 `subscription`）。
