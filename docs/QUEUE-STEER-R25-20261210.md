# R25：插话行、排队输入与上游换代下的等待结算（0.9.6）

日期：2026-12-10。生产 Hub：0.9.6（01:14 部署 `1de2716`，02:00 重新部署 `c39e843`，镜像 `40dcf716177a`；回滚镜像 `rollback-20261210-v096-r25`、`rollback-20261210-v095`）。提交（main）：`1de2716`（修复与测试）、`c39e843`（任务面读取补排队等待态）。0.9.7（`1482d9a` 起）省略 `mode` 跟随会话输入路由，auto 落到排队的输入同样由 hub 排队；生产复测见本文「生产复测」与 `docs/MCP-WAIT-ACCEPTANCE-CASES-20261208.md` §8.19。

## 生产实测事实（0.9.5，2026-12-10 00:14–00:45）

会话 `sess_c93f6c07-21ae-4b40-8288-70f1eccb6841`，模型 `new-provider-2/ake_code`，原生 `zcode_wait`。原始记录与手机页截图：`.local/acceptance-r24-20261210/NOTES.md`。

| 场景 | 桌面事实 | 0.9.5 的回执 |
|---|---|---|
| T1（send，前台 110 秒）进行中收到一条 guide | 插话用户行 00:17:22 落盘（`turnSteerDelivery=guide`、`inputPresentation=user_steer`），回合继续，00:17:24 给出最终回复 | guide 句柄正确；**T1 句柄取到插话前的工具调用行**（正文空） |
| T2（queue，T1 进行中发出） | 桌面受理为排队输入，始终停在队列里，从未执行 | **`completed`，结果是 T1 的回复** |
| T3 + T4（queue，无插话）；T5 + T6（queue，手机页全程挂着订阅） | 回合结束后队列不自动消费（`autoDrain=true`，面板提供「立即 / 编辑 / 移除」）；该会话的 Goal 记录自 12-08 13:58 起是 `paused` | T4、T6 句柄凭 T3、T5 的回复报 `completed` |

三条残留排队项已在手机页用「移除待发送消息」清空。发送撞上 Hub 上游换代（00:36:37，heartbeat-timeout 后重连）时返回裸错误 `ChannelClient disposed`，桌面日志确认未送达。

## 官方契约依据

来源：官方桌面安装包内的源码（本机解包于 `/tmp/zcode-web-build/repo`，提交 `6ee88b6`；桌面版本 4.2.0）。

| 事实 | 位置 |
|---|---|
| 队列不持久化，CLI 进程死亡即丢；`queueStateSchema` = `items / autoDrain / pauseReason`（stopped / manual / error） | `packages/shared/src/zcode-protocol-v4/snapshot.ts:217`、`:245` |
| 只有 guide（在下一个工具边界送达、同一轮继续）带 `user_steer`；运行中「立即发送」会取消旧回合并作为普通用户消息开新回合 | `apps/zcode-cli/docs/design/v2/loop/turn-steering.md:251` |
| `activeWorks` 的 kind 含 `turnSteer`——插话自己是一条在途工作 | `packages/shared/src/zcode-protocol-v4/snapshot.ts:48`、`:61` |
| `sendQueuedNow` 固定为 `reserve → stop barrier → start/promote → remove`：外部调用取 `after-current` 租约并打断正在跑的回合；桌面内部自动消费（`autoDrainPromotion`）才是 idle-only | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/handlers/queue.ts`（`sendQueuedNow`）、`…/commands/executor.ts`（`V4CommandExecutionContext`） |
| 桌面自动发出队首的闸门：队列未暂停、队首待发、会话空闲，且会话没有 Goal 或 Goal 已完成；Goal 为 `active` / `paused` / `budget_limited` 时不放行也不重试。机制与实测见 `docs/QUEUE-GOAL-R27-20261210.md` | `…/zcode-protocol-v4/queue-auto-drain.ts`（`shouldAutoDrainV4QueueHead`）、`…/zcode-protocol/v4-bridge.ts`（`autoDrainV4QueueIfReady`）、`…/tests/v4-native-queue.test.ts:522` |

## 修复

| 编号 | 根因 | 修复 |
|---|---|---|
| R25-A 插话后取错结果行 | R24 靠「分类时回合仍在跑」把插话行补登记为非边界；分类晚于回合结束时插话行已落盘，被当成下一条用户行，切片止于它 | 插话行按行元数据恒不作回合边界（`lib/terminal.mjs` `summarizeMessage` 的 `steer`；`lib/execution-wait.mjs` `sliceFresh` 三个分支）；归属按全部在途工作的 `turnSourceCommandIds` 比对 |
| R25-B 排队输入未执行却报完成 | 回执 `delivery: queue` 的输入在输入行落盘前，按「基准行之后的稳定回复」兜底结算，拿到的是别的回合的回复 | 输入行落盘前不结算，按队列与空闲事实判定（见下表） |
| R25-C 发送撞上游换代 | 发送路径把连接处置错误原样抛出 | 发出前失败 = `upstream-reconnecting`（未送达，可重试）；发出后失败 = `send-unconfirmed`（带 `command_id`，先核对再重发） |
| R25-D queue 依赖桌面队列 | codex 的 `mode: queue` 直接进桌面队列；会话 Goal 未完成时桌面不自动发出 | hub 传输下 codex 角色的 queue 改由 hub 排队（`hub/server.mjs` 的 `deferredSend` / `flushDeferred`） |
| R25-E 作答后重放旧的 input_required | `input_required` 是句柄的驻留状态，续等时直接重放缓存 | 续等先核对 pending；交互已解决则复位为 working 继续驱动 |

R25-A～D 来自 0.9.5 生产实测；R25-E 是审读续等入口时发现、由受控用例复现的。

## 现行行为

回执 `delivery: queue`（输入行尚未落盘）：

| 桌面事实 | 回执 | 调用方 |
|---|---|---|
| 输入仍在桌面队列，`autoDrain=false` | `status: stalled` + `stall_reason: queue-held` + `queue` + `hint` | 在 ZCode 界面或手机页恢复队列，或移除排队项后待会话空闲用 `send` 重发；同句柄续等 |
| 输入仍在桌面队列，会话空闲满 60 秒仍未发出，且队首待发、未被编辑锁定、队列未暂停——是会话的 Goal 记录挡住了队列 | `stalled` + `queue-stuck` + `cause: session-goal`（附快照的 `goal`） | 在界面或手机页对这条排队项点「立即」，或清空该会话的目标；同句柄续等 |
| 输入仍在桌面队列，会话空闲满 60 秒仍未发出，队首被编辑锁定或前面还有别的排队项 | `stalled` + `queue-stuck` | 在界面或手机页对这条排队项点「立即」；同句柄续等 |
| 输入不在队列、也从未进入历史，会话空闲满 30 秒 | `failed` + `last_error.code: queued-input-dropped` | 任务未执行，重新发送 |
| 输入仍在队列，前一回合还在跑 | `working` + `waiting_on: queue` + `queue`（快照带 Goal 时附 `goal`） | 继续等 |
| 输入行落盘 | 回到常规回合等待 | — |

`stalled` 的两类回执保持句柄 working、可续等；同一原因 120 秒内不重复回执，期间 wait 继续阻塞。

hub 排队（hub 传输、codex 角色、`mode: queue`，以及省略 `mode` 跟随会话路由落到排队的输入；`capabilities.deferredQueue: true`）：

| 时点 | 回执 |
|---|---|
| 受理时会话空闲 | 立即发出：`delivery: startNow`，带桌面 ack |
| 受理时会话忙或读不到状态 | `delivery: deferred`，`inputId` 即 commandId；`zcode_wait` 回 `working` + `waiting_on: deferred` + `queue_position` |
| 会话空闲（前台回合结束、无待回答、桌面队列为空） | 派发器以同一 commandId 发出（桌面按 `sourceCommandId` 幂等），句柄归位，同句柄等到它自己的回复 |
| 上次发送结果不明 | 重试前先核对历史与桌面队列：已在历史 → 归位为已发出；在桌面队列 → 归位为 `delivery: queue` |
| 正文非法等确定性失败 | `failed` + `last_error.code: deferred-send-failed` |
| 登记起满一个等待上限（默认 3 小时）仍未发出 | `unknown` + `unknown_reason: stale`，不再派发 |

立即发出失败且可重试（`send-not-accepted` / `upstream-reconnecting`）时转为排队；结果不明（`send-unconfirmed`）或撞上待回答交互时原样返回错误，不排队。手机页（phone 角色）与 direct 传输的 queue 仍走桌面队列。

| 参数 | 默认 | 含义 |
|---|---|---|
| `ZCODE_WAIT_QUEUE_STUCK_MS` | 60000 | 输入仍在桌面队列、会话空闲满此时长未消费 → `queue-stuck` |
| `ZCODE_WAIT_QUEUE_DROP_MS` | 30000 | 输入不在队列也从未进入历史、会话空闲满此时长 → `queued-input-dropped` |
| `ZCODE_WAIT_QUEUE_REPORT_MS` | 120000 | 同一 stall 原因两次回执的最小间隔 |
| `ZCODE_HUB_DEFER_FLUSH_MS` | 5000 | hub 派发器扫描间隔 |

排队正文随句柄写入 hub 的 `operations.json`（hub 重启后继续派发），发出或失败时删除。桌面把输入排进队列时，`zcode_send_message` 回执附 `queue` 摘要（`autoDrain / pauseReason / count / items`），队列已暂停、或快照显示会话 Goal 未完成时附 `warning`（后者带 `goal`）；`zcode_read_session(include_state)` 同样带出队列与 `state.goal`（`status / targetId / objective`）；`GET /v1/operations/:id` 与 wait 回执同源地带出 `waiting_on: queue | deferred` 与 `goal`。

## 测试

| 文件 | 条数 | 覆盖 |
|---|---|---|
| `test/wait-queued-input.test.mjs` | 22 | R25-B 六种形态（队列暂停、空闲不消费、被丢弃、被消费后按自己的回合完成、快照无队列信息、startNow 保持原口径）；`inspect` / `state()` 的队列摘要；send 回执；R25-C 两种发送失败；R25-E 作答后恢复、核对失败不误恢复；R27 十条（生产行序复刻：快照 `verified` 而队列被 Goal 记录挡住 → `cause: session-goal`、快照 `paused` 同判、队首被编辑锁定不归因、不是队首不归因、快照不带 `autoDrain` 不归因、队列暂停优先、`inspect` / `state()` / 排队回执带出快照的 Goal、无 Goal 或已完成不附、`desktop-queue-pending` 写明原因、队列项的 `editLocked`） |
| `test/wait-interjection.test.mjs` | +5 | R25-A：真实行序复刻（分类晚于回合结束）、去掉插话标记的反向用例、两条插话行被跨过且后续任务行仍是边界、五种落库形状、归属按全部在途工作比对 |
| `test/hub-deferred-queue.test.mjs` | 5 | R25-D：真实 hub 进程 + 夹具桌面——忙时排队并在空闲后发出、同会话串行（含任务面读取的排队位置 1 / 2）、空闲直发、phone 角色不受影响、hub 重启后继续派发 |

全量 `npm test` 331/331（309 + 22；`c39e843` 114 秒）。撤掉对应修复时用例失败：去掉 R25-B 的延迟输入守卫 → 4 条；恢复 `input_required` 旧缓存 → R25-E；关掉 hub 排队入口 → 4 条。

PW 受控 80/80（`c39e843`，2026-12-10 01:25–02:00，按 A→J 逐组首轮全过，无重试；证据位置见 `docs/MCP-WAIT-ACCEPTANCE-CASES-20261208.md` §8.18）。

## 生产探针（0.9.6，2026-12-10 01:15）

会话空闲时以 `mode: queue` 发送一条自检消息：回执 `delivery: startNow`、桌面 ack 受理，句柄 `op_4cc5974995d41bde71a7e4ee`。桌面回合在 01:15:28 失败（`ake_code` 403「用户额度不足」）。`zcode_wait(180000)` 81 毫秒返回 `failed` + 结构化 `last_error`（`provider_not_configured` / `auth_failed` / 403 / `retryable: false`），Hub 日志 `[wait] … status=failed elapsed=2ms`。失败发生在受理后 0.8 秒，本探针覆盖空闲直发与错误回执；上游返回 403，没有模型用量。

## 生产复测（0.9.7，2026-12-10）

1. R25-A：A3（前台回合结束后后台 `sleep 25`）进行中显式 guide → 插话行带 `steer: true` 落盘、回合继续，插话句柄与原任务句柄都返回该运行的最后一条输出（`docs/MCP-WAIT-ACCEPTANCE-CASES-20261208.md` §8.19 的 run3、run7）。
2. R25-D：A2 进行中发出 B2 → 回执 `delivery: deferred`，hub 在会话空闲时发出；A2 的后台工作结束并续接后，两个句柄各拿到自己的回复（同上 run4、run9）。hub 在前台回合结束时即可发出排队输入，这时前一个任务的后台工作可能仍在跑，结果按运行归属（`docs/RUN-ATTRIBUTION-R26-20261210.md`）。

## 已知边界

- 桌面 4.2.0 自动发出排队输入的条件：队列未暂停、队首待发且未被编辑锁定、会话空闲，且会话的 Goal 记录不存在或已完成。没有 Goal 的会话里，排队项在回合结束后或入队后数秒内自动发出（2026-12-10 四次实测）；Goal 记录未结束（`active` / `paused` / `budget_limited`）时不发出，被 Stop 暂停的记录会一直占着闸门。生产会话 `sess_c93f6c07…` 的 Goal 记录自 12-08 13:58 起是 `paused`，上表 T2 / T4 / T6 三次排队项不动都发生在它上面；它的远控快照却显示 `goal.status: verified`，所以 bridge 按队列行为判定（`cause: session-goal`）。手机页与 direct 传输的 queue 仍走桌面队列：句柄回 `stalled / queue-stuck`，在界面或手机页点「立即」或清空该会话的目标后发出。hub 传输下 codex 角色的 queue 由 hub 排队，不受该闸门影响。机制、证据与回执字段见 `docs/QUEUE-GOAL-R27-20261210.md`。
- 旧桌面不给用户行带 `sourceCommandId`（W03），其排队输入不做队列判定，沿用既有兜底。
- 回合在产生首条助手行之前失败、且桌面没有留下收尾行时，仍无可结算的行。
- hub 排队以「会话空闲（前台回合结束、无待回答、桌面队列为空）」为发送条件；同会话更早的句柄仍在等自己的回合且没有 waiter 在驱动时，先等它结算。会话被界面或手机页占用时继续等。转 `stale` 的排队句柄不再派发，正文随句柄留在数据文件里。
