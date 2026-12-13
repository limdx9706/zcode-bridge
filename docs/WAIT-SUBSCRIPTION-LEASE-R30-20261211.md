# R30 设计说明：等待订阅的在用租约与运行时换代重建（0.11.4）

范围：`zcode_wait` 的会话订阅观察者（`conversationFeed`，R29-1 引入）的生命周期口径——在用计数、闲置回收条件、失效句柄语义、运行时换代后的订阅重建。Windows 真机缺陷证据与修复要求见 docs/WAIT-FEED-LEASE-R30-20261211.md；终态检测与恢复窗（`feedRecoveryMaxMs`）见 docs/WAIT-INTERRUPT-R29-20261210.md。版本基线 0.11.4。

## 1. 在用计数（在用的订阅不被回收）

使用者 = 正在进行的 `waitEngine.wait` 调用（调用方等待片与 sweeper 推进片都算）。缓存条目（`hub/hub-wait-engine.mjs` 的 `feedCache`）带三个字段：`handle` / `lastUsedAt` / `inUse`。

- 等待调用开始 `acquireFeed`：`inUse += 1`，`lastUsedAt` 刷新。
- 等待结束（返回/抛错/abort/预算耗尽）`release`：`inUse -= 1`，归零时重置 `lastUsedAt`（闲置自最后一个使用者结束起算）。释放经 `try/finally` 保证任何结束路径都归还；调用方包装层用 `return await`——async 函数里 `return promise` 会先走 finally 再等 promise 落定，只有 `return await` 才是「等真正结束才归还计数」。
- 两个持有点：`wait` 包装（真实调用方）整段等待持有；`sweepOnce` 对每个条目的推进片（一个 `chunkMs`）持有。sweeper 对仍在工作的条目每轮重新 acquire——条目活多久就连续在用多久，回收只会发生在条目到达终态之后。

不变量：只要有调用方挂等，上游订阅与运行时退出监听一直在；静默活任务不产生任何 hub→桌面读取（事件分支挂等，零轮询）。

## 2. 回收条件

`evictIdleFeeds`（sweeper 每 tick 首步执行）：仅回收 `inUse === 0` 且 `lastUsedAt` 早于 `Date.now() - feedIdleMs()` 的条目。闲置阈值 `ZCODE_WAIT_FEED_IDLE_MS`（默认 60 000），扫描间隔 `ZCODE_WAIT_SWEEP_MS`（默认 5 000）。回收动作：`handle.dispose()` → 删缓存条目 → 记一行 `[feed] evict`（含会话末 8 位、`idleMs`、`reason=idle-expired`）；新建记 `[feed] create`（含 `idleMs` 配置）。

## 3. 失效句柄语义

句柄一经 dispose 永不冒充健康：

| 成员 | dispose 后 |
|---|---|
| `healthy()` | `false` |
| `view()` / `rawState()` / `viewFresh()` | `null` / `null` / `false` |
| `lastRuntimeExit()` | `null` |
| `waitForChange()` | 立即 resolve（不挂等死句柄） |
| `observeRuntimeExit()` / `refresh()` | no-op |
| `status()` | 带 `disposed: true` |
| `dispose()` | 幂等，重复调用无害 |

引擎侧配套：驱动循环每轮重取句柄（`readers.feed` 每次调用都重解析缓存），回收后拿到新句柄或无句柄——无句柄按「无订阅」处理回落轮询分支。healthy 为 false 但条目仍有引用时，`healthy()` 触发一次后台 `refresh()`（恢复/重订推进），推进失败走既有轮询。

## 4. 运行时换代后的重建

桌面口径：订阅方收到 `onAgentRuntimeExited` 必须重发 subscribe（运行时换了，旧订阅绑定旧运行时）。broker 收到退出事件（按 `workspaceKey` 过滤到本工作区）：

1. **按事件结算当轮等待（0.11.5）**：`feed.lastRuntimeExit` 落账（`exitedAt` 供引擎的近期退出门控），看门一见到事件即唤醒等待、放弃在途读取，退出后的 `readHistory` 用 `ZCODE_WAIT_EXIT_READ_MS`（默认 3 秒）短上限。在途与否只认退出前观察，`last_error.works` 列出被中断工作，回执带 `settle_path=history|projection|exit-event`，读取超时或失败附 `result_partial=true`；句柄结算为 `cancelled` + `runtime-interrupted`（带 `exitCode/cause/exitedAt`）。结算只依赖事件落账，不依赖重建完成；受控栈退出事件到返回 43–70ms。
2. **标记待重建**：`subState → recovering`、`rawFresh = false`、`pendingRebuild = true`、唤醒全部等待者。此后 `healthy()` = false → 引擎回落轮询分支持续推进，投影不冻结（`rawFresh=false` 与代际检查使视图不被采信）。
3. **重建**：下一次 `buildLease` 见到 `pendingRebuild` 先**释放旧租约**再重订——broker 的 `subscribeImpl` 对已有订阅是 joinShared（并入既有上游订阅），不先释放会 join 回已死的订阅条目；`unsubscribe` 与新 `subscribe` 同连接按序发出。重建失败走有界退避（1s→10s）。
4. **超时如实**：超过 `feedRecoveryMaxMs`（30s）仍不可恢复 → 句柄转 `unknown` + `unknown_reason='state-unconfirmed'`（沿用 R29-1 恢复窗语义），绝不伪造成 completed；句柄保留可续等，重建成功即恢复事件驱动。

## 5. 观测面（R30-4）

`/v1/admin/observe` 增 `waitFeeds`（`hubEngine.feedObservations()`）：`session_id`（末 8 位）、`in_use`（引擎侧在用计数）、`refs`（broker 上游引用数）、`sub_state`、`frames`、`last_frame_age_s`、`idle_ms`、`disposed`。与 `subscriptions` 对照可定位「挂等中的订阅是否被回收」「订阅是否还挂在旧运行时」。hub 日志：订阅回收与新建各一行（§2）；`[wait]` 对超时片（`wait_timed_out`）也记一行——「等待片挂到预算耗尽」事后可对账。

## 6. 可注入阈值

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `ZCODE_WAIT_FEED_IDLE_MS` | 60 000 | 订阅闲置回收阈值（最后一个使用者结束起算） |
| `ZCODE_WAIT_SWEEP_MS` | 5 000 | sweeper 扫描间隔（回收检查也在此节拍） |
| `ZCODE_WAIT_FEED_CHUNK_MS` | 5 000 | 事件分支单次挂等片的超时上限 |
| `ZCODE_WAIT_FEED_RECOVERY_MS` | 30 000 | 订阅恢复宽限窗（超时转 state-unconfirmed） |

受控测试用 `ZCODE_WAIT_FEED_IDLE_MS=1500` / `ZCODE_WAIT_SWEEP_MS=1000` 把回收周期压到 1–2s（`test/r30-feed-lease.test.mjs`）。

## 7. 测试映射（`test/r30-feed-lease.test.mjs`）

| 用例 | 断言 |
|---|---|
| ① 跨多个回收周期后运行时退出 | 挂等 ≥3 个回收周期后 `exitRuntime` → 同片 ≤15s 内 `cancelled` + `runtime-interrupted`（带退出码）+ 中断前输出 |
| ② 同样时序正常完成（前台/后台各一） | 相位/后台签名变化在挂等中到达 → 同片 ≤15s `completed`（前台 `replyDelayMs` 静默后完成；后台 `setBackground` 完成） |
| ③ 跨多回收周期订阅不被回收 | 订阅 id 不变、无重订（actionCounts 不增）、静默读取 0；随后 `exitRuntime` 仍按事件结算 |
| ④ 等待结束后在用归零并回收 | 正常完成/超时/abort/读取抛错各路径归还计数；闲置满阈值后 `wait:` 引用清空、`[feed] evict` 日志出现 |
| ⑤ 失效句柄语义（单元） | dispose 后 healthy false / view null / waitForChange 立即返回 / dispose 幂等 |
| R30-2 重建（单元） | 退出事件 → healthy 立即 false、恰一次额外 `subscribeConversationV4`、新订阅 id、恢复后 healthy true、`lastRuntimeExit` 可读 |
| R30-1 单元 | 读取抛错不回收句柄、等待正常结束归还；sweeper 推进把终态条目在闲置后回收 |

R29-1 六项验收（`test/r29-wait-interrupt.test.mjs`）保持通过——租约口径是 R29-1 生命周期的收紧，不改变终态检测语义。

## 涉及文件

`hub/hub-wait-engine.mjs`（feedCache 三字段 + acquire/release + evictIdleFeeds 条件 + feedObservations + `[feed]`/`[wait]` 日志）、`hub/subscription-broker.mjs`（pendingRebuild + 失效句柄语义 + 重建先释放旧租约）、`lib/execution-wait.mjs`（drive 逐轮重取 + 近期退出门控前置）、`hub/observe.mjs` + `hub/server.mjs`（waitFeeds 装配与透传）、`mcp/tools.mjs` + `README.md` + `skills/zcode-bridge/SKILL.md`（workspace 必须是设备上已存在的目录）、`test/r30-feed-lease.test.mjs`。
