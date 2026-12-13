# R30（0.11.4）：挂等中的会话订阅被闲置回收

验收方：Codex。发现于 2026-12-11 19:56–20:14 的 R29-1 Windows 真机验收。开发会话：`sess_c93f6c07-21ae-4b40-8288-70f1eccb6841`。

## 一、结论

经 hub 的一次等待片里，任务在等待开始 60 秒之后才终结（运行时中断或正常完成）时，这一片收不到终态：挂到预算耗尽返回 `working`（`wait_timed_out: true`，或 `waiting_on: background` 且后台任务显示仍在运行）。对同一句柄再等一次会立刻得到正确终态。Mac 与 Windows 均复现，与是否崩溃无关。direct 传输每片自建自释订阅，不受影响。

R29 的夹具与真机用例里，终结事件都发生在等待开始 60 秒内，所以没有覆盖到。

## 二、证据

| 编号 | 设备 | 场景 | 等待片 | 任务终结 | 等待结果 |
|---|---|---|---|---|---|
| E1 | Windows 4.2.0 | 会话结束自己的运行时宿主（PID 16044） | 19:56:20 起 240s | 19:57:47 结束；桌面 19:57:48.701 发出 runtime exited；19:58:04 RPC 读到 `completedInterrupted` | 20:00:21 耗尽仍 `working`；20:00:25.87 才结算 `cancelled` / `runtime-interrupted`（相位归属） |
| E2 | Windows 4.2.0 | 中断后的新任务正常完成 | 20:02:16 起 180s | 回合 20:03:33 完成 | 20:05:16 耗尽仍报后台运行中（163s）；20:05:35 再等 153ms `completed` |
| E3 | Mac 4.2.0 | 无崩溃，后台 `sleep 75` 正常完成 | 20:10:14 起 150s | 后台 20:11:50 结束，回合 20:11:59 完成 | 20:12:44 耗尽仍报后台运行中（128s）；20:13:34 再等 191ms `completed` |

- Windows 桌面日志 `C:\Users\admin\.zcode\v2\logs\2026-12-11.log`：19:57:48.671 runtime host control close → .678 protocol client closed → .701 agent process exited（unexpected）→ .731 cleanup completed；19:58:05 新运行时启动；20:00:23.018 `zcode-agent.onAgentRuntimeExited subscribed`（hub 新建订阅）；20:05:18.016 同上。桌面侧从宿主退出到发出事件是 30ms。
- hub 观察面：期间上游连接始终 `connected`，generation 未变，没有 `upstream-lost` / `upstream-generation-changed` 事件。
- RPC 权威读取（`zcode_read_session`）在终结后立刻读到正确相位，说明链路与桌面状态都正常。

## 三、根因

- `hub/hub-wait-engine.mjs` 的 `feedFor()` 只在被调用时刷新 `cached.lastUsedAt`，而它每个等待片只调用一次（`readersFor()` 在 `waitEngine.wait` 开头）。
- 同文件 `evictIdleFeeds()` 在每个 sweeper tick（5s）开头执行，把 `lastUsedAt` 早于 60 秒的条目 `dispose()` 并从缓存删除，不看这个句柄是否仍有等待片在用。
- `hub/subscription-broker.mjs` 的 `conversationFeed()` 句柄 `dispose()` 后释放了上游订阅、摘掉了运行时退出监听，但 `subState` 仍是 `live`，`healthy()` 仍返回 `true`。
- `lib/execution-wait.mjs` 的 `drive()` 在开头取一次 `feed`（`readers.feed(entry)`），之后一直用它：视图冻结在回收前，`waitForChange()` 不再被唤醒，也不回落权威读取，直到这一片预算耗尽。

时间线对得上：E1 的等待片 19:56:20 开始，订阅在 19:57:2x 被回收，宿主 19:57:47 被结束；20:00:23 hub 新建订阅，20:00:25.87 结算。E2、E3 同理。

## 四、修复要求

### R30-1 在用的订阅不被闲置回收（必须）

- 闲置的定义改为「最后一个使用者结束起 60 秒」。使用者指正在进行的 `waitEngine.wait` 调用，调用方的等待片与 sweeper 的推进片都算。缓存条目加在用计数：等待调用开始时加一，调用结束（返回、抛错、abort、预算耗尽）时减一，放在 `try/finally`；`evictIdleFeeds()` 只回收在用计数为 0 且闲置满 60 秒的条目。
- 回收后的句柄不得再冒充健康：`conversationFeed()` 句柄被 `dispose()` 后，`healthy()` 返回 `false`、`view()` 返回 `null`、`waitForChange()` 立即返回。
- `drive()` 每轮循环重新取句柄，不再开头取一次用到底；当前句柄已失效时按「无订阅」处理并重新获取。
- 不变量：有调用方在挂等，它的上游订阅与运行时退出监听就一直在；静默期间 hub→桌面的读取仍是 0（R29-1 验收 2、5 保持通过）。

### R30-2 运行时退出后的订阅重建（必须）

- 桌面运行时进程换代后，旧运行时上的会话订阅不再推帧（桌面源码口径：订阅方收到重启事件必须重发 subscribe）。hub 收到 `onAgentRuntimeExited` 后：当前在用的等待按事件结算；该工作区的会话订阅标记为待重建；之后的等待（同片续等或新句柄）必须拿到绑定到新运行时的订阅。
- 重建失败按有界退避重试，超过恢复窗（`feedRecoveryMaxMs`）如实返回 `unknown` / `state-unconfirmed`，不得冻结在旧投影。

### R30-3 测试补位（必须）

- 闲置阈值与扫描间隔可注入（构造参数或环境变量），默认值不变（60s、5s）。
- 新增用例（受控栈，阈值调到 1–2s）：
  1. 等待开始后经过 3 个以上回收周期再让运行时退出 → 同一片内 15s 内 `cancelled` + `runtime-interrupted`（带退出码）。
  2. 同样时序下的正常完成（前台结束、后台任务结束各一条）→ 同一片内 15s 内 `completed`。
  3. 挂等跨越多个回收周期：订阅没有被回收（上游订阅引用数不变、没有重新订阅），静默期间读取计数为 0。
  4. 等待结束（正常返回、超时、abort、读取抛错）后在用计数归零，闲置满阈值后被回收。
  5. 句柄 `dispose()` 后 `healthy()` 为 `false`、`view()` 为 `null`。
- R29-1 现有六项验收保持通过。

### R30-4 观测性（应该）

- `GET /v1/admin/observe` 增加订阅列表：会话 ID 末 8 位、在用计数、引用数、订阅状态、帧数、最后一帧距今秒数。
- hub 日志：订阅回收与新建各一行（含原因）；`[wait]` 对超时片也记一行。

### R30-5 文档（应该）

- 设计说明写最终口径：在用计数、回收条件、失效句柄语义、运行时换代后的重建；`docs/WAIT-INTERRUPT-R29-20261210.md` 指向它。
- `zcode_create_session` 的工具描述、README 与 skill 写明：`workspace` 必须是设备上已存在的目录，否则会话里的命令行与 MCP 都起不来。

### 交付

- 版本号 0.11.4，独立提交，提交信息写清根因；不 push、不部署。
- 目标测试与全量 `npm test` 的结果、逐项清单、提交哈希。

## 五、验收标准

1. 终结事件发生在挂等开始 90 秒之后：运行时中断 → 15 秒内 `cancelled` + `runtime-interrupted`；正常完成 → 15 秒内 `completed`。Mac 与 Windows 各做两项。
2. 长静默的活任务保持 `working`，静默期间 hub→桌面读取为 0。
3. 中断结算后，同一会话立刻发新任务，在同一次等待里挂到 `completed`。
4. 旧句柄终态不变；句柄闲置 60 秒后被回收，不泄漏。
5. R29-1 现有六项夹具验收与全量 `npm test` 通过。

## 六、复现步骤

受控栈把闲置阈值调到 1–2 秒：发任务 → 发起等待 → 等待开始后经过 3 个以上回收周期 → 让任务终结 → 断言同一片内的终态与耗时。真机步骤：会话先 `sleep 90` 再结束自己的运行时进程（Mac 为 `zcode-cli`，Windows 为它的父进程 `zcode-runtime-host.exe`），`zcode_wait` 用 240 秒的单片预算，从结束进程到返回应小于 15 秒。


## 七、验收记录（2026-12-11 21:35–21:58）

hub 0.11.4 于 21:35 部署（preflight、rsync、deploy.sh、healthz、release-cleanup 全过）。提交：`89655dc`（R30-1）、`42b059f`（R30-2）、`db27323`（R30-3）、`0206e9f`（R30-4）、`74f1279`（R30-5）、`c928b64`（版本号）。

### 真机

终结事件都发生在挂等开始 90 秒之后；客户端是仓库当前代码起的 stdio MCP，单片预算 240–300 秒。

| 设备 | 场景 | 挂等开始 | 任务终结 | 返回 | 终结后耗时 |
|---|---|---|---|---|---|
| Mac 4.2.0 | 后台 `sleep 100` 正常完成 | 21:36:37 | 回合 21:38:36 完成 | `completed`，同一片 | 2.3s |
| Mac 4.2.0 | 结束本会话的 `zcode-cli` | 21:39:49 | 21:41:58 退出事件 | `cancelled` + `runtime-interrupted` | 11.3s（本机同时在跑全量测试） |
| Windows 4.2.0 | 后台 `sleep 100` 正常完成 | 21:44:23 | 回合 21:46:27 完成 | `completed`，同一片 | 0.9s |
| Windows 4.2.0 | 结束本会话的运行时宿主 `zcode-runtime-host.exe` | 21:46:48 | 21:48:47.9 退出事件 | `cancelled` + `runtime-interrupted` | 2.8s |

- hub 侧：`/v1/admin/observe` 的 `waitFeeds` 在挂等 61 秒、71 秒时仍是 `in_use: 1`、`sub_state: live`；hub 日志在挂等期间只有 `[feed] create`，没有 `[feed] evict`；等待结束、闲置满 60 秒后出现 `[feed] evict … reason=idle-expired`。
- 同一时间其他调用方的两条真实任务（支付运营 05I-10、05I-11）在挂等 135 秒时完成任务并当场结算。修复前的同样时序见第二节 E1–E3。

### 测试

- 验收方独立全量：426/426（1000.0s），`NPM_TEST_EXIT=0`。
- `test/r30-feed-lease.test.mjs` 与 `test/r29-wait-interrupt.test.mjs` 两个文件并行合跑 4 轮，每轮 15/15。开发侧首轮合跑出现过 1 次失败，用例名没有留下；之后开发侧 6 轮、验收侧 4 轮均未复现，原因未确定。官方入口 `npm test` 是串行跑文件（`--test-concurrency=1`）。

### 同批补齐的 Windows 真机项（R29 遗留）

- R29-2：ZCode 自己开的 build 会话 `sess_834e49f7-8e42-453c-bde3-ccbb0104fbc4` 里写文件触发审批，`zcode_wait` 自动批准（`allowOnce`）后 31 秒 `completed`，回执 `auto_approved` 列出该审批。
- R29-3：流式输出的目标上暂停、恢复各 3 次全部 accepted（单次 2.4–4.8 秒，重发 1–3 次）；设目标 → Stop → 目标转为 `paused` → `mode=queue` 的输入以 `startNow` 送达并在 5 秒内 `completed`；`zcode_goal_clear` 受理，读回 `goal: null`；`zcode_goal_get` 回执带 `session.workspace`。


### 原生路径复测（2026-12-11 23:47 – 12-12 00:13）

Codex 重启后由 MCP 服务进程（23:42 加载 `main=fafe169`）直接调用工具：`zcode_send_message(wait_seconds: 0)` → 单次 `zcode_wait(timeout_ms: 10800000)`。

| 设备 | 场景 | 结果 |
|---|---|---|
| Mac | 后台 `sleep 250`，跨 240 秒分片 | 两片共 301.2 秒，调用方只见一次返回 `completed`；挂等期间订阅未被回收，等待结束闲置满 60 秒后回收 |
| Mac | 前台回合进行中结束本会话 `zcode-cli` | `cancelled` + `runtime-interrupted`，`verdict_source: subscription`，退出后 30.8 秒返回 |
| Mac | 中断后的新任务 | `completed`，末条助手行完成后 1.9 秒返回 |
| Windows | 前台回合进行中结束本会话的 `zcode-runtime-host.exe` | `cancelled` + `runtime-interrupted`，退出后 5.2 秒返回 |
| Windows | 中断后的新任务 | `completed`，末条助手行完成后 1.0 秒返回 |

订阅在挂等中不再被闲置回收、分片续等对调用方透明，这两项在原生路径上成立。同一轮实测里 Mac 上退出后的结算时延超过 15 秒、等后台期间退出回 `completed`、等后台的读取节奏，三项的证据与修复要求见 docs/WAIT-BG-SETTLE-R31-20261212.md。
