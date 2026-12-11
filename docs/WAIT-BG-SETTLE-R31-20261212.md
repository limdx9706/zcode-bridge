# R31（0.11.5）：等后台期间的结算口径、读取节奏与中断结算时延

验收方：Codex。发现于 2026-12-11 23:47 – 12-12 00:13 的 0.11.4 原生路径复测（Codex 直接调用 MCP 工具 `zcode_send_message` → `zcode_wait`，单次 `timeout_ms: 10800000`）。开发会话：`sess_c93f6c07-21ae-4b40-8288-70f1eccb6841`。

## 一、结论

0.11.4 的主链路在原生路径上成立：挂等期间订阅不再被回收，一次调用跨过 240 秒分片边界不提前返回，运行时在前台回合进行中退出时结算 `cancelled` / `runtime-interrupted`，中断后的新任务照常完成，Mac 与 Windows 均如此。

同一轮实测暴露三个问题，都在「回合已结束、本操作还有后台工作在跑」这段等待和「运行时退出之后」的结算上：

1. 等后台期间运行时退出，`zcode_wait` 回 `completed`，不带 `runtime-interrupted`。后台工作是被退出带走的，调用方从回执上分辨不出来。
2. 运行时退出后的结算要等一次桌面 RPC。Mac 上运行时刚退出时桌面 15–20 秒不响应，结算被拖到 18–31 秒。
3. 订阅存活时「等后台」的读取节奏是约 2.1 秒一次（0.8 秒冷却 + 一次约 1.3 秒的 history 读取），设计口径是 15 秒一次。R29-1 之前这段是纯轮询、15 秒一次；改成订阅驱动后，无订阅分支里的 `backgroundPollMs` 没有带到订阅存活分支。

另有一项未定位：跨分片的等后台任务在末条助手行完成后 20.7 秒才结算，单片同样的任务 1.8 秒。

## 二、证据

环境：MCP 服务进程为 23:42 重启后加载的仓库代码（`main=fafe169`，0.11.4），hub 0.11.4（21:35 部署），桌面 4.2.0。时间为北京时间，取自 hub 日志、工具回执和 hub 观察面。

| 编号 | 设备 | 场景 | 挂等开始 | 终结事件 | 等待结果 | 终结后耗时 |
|---|---|---|---|---|---|---|
| E1 | Mac | 后台 `sleep 250`；回合 23:48:09 结束后进入等后台；跨 240 秒分片 | 23:47:45.7 | 末条助手行 23:52:26.270 完成 | 23:52:46.938 `completed`；两片共 301.2 秒，调用方只见一次返回 | 20.7s（未定位） |
| E2 | Mac | 回合 23:55:55 结束，后台工作 `exec_8a181b69` 在跑；23:57:27 结束本会话 `zcode-cli` | 23:55:23.8 | 23:57:27 运行时退出（23:57:28 出现新的 `zcode-cli`，PID 71111） | 23:57:45.638 `completed`，无 `last_error`；回执 `background` 里该工作仍是 `running`、`endedAt: null` | 18.6s，口径错（问题 1） |
| E3 | Mac | 前台 `ping -c 95` 进行中结束本会话 `zcode-cli` | 23:59:33.7 | 00:01:24.022 退出事件 | 00:01:54.845 `cancelled` + `runtime-interrupted`，`verdict_source: subscription` | 30.8s（问题 2） |
| E4 | Mac | E3 之后同会话发新任务 | 00:02:50.7 | 末条助手行 00:02:54.7 完成 | 00:02:56.694 `completed` | 1.9s |
| E5 | Windows | 核对进程链后在前台结束本会话的 `zcode-runtime-host.exe`（PID 16512） | 00:05:46.0 | 00:07:44.509 退出事件 | 00:07:49.755 `cancelled` + `runtime-interrupted`；引擎记录中断的时刻与事件差 43ms | 5.2s |
| E6 | Windows | E5 之后同会话发新任务 | 00:08:07.3 | 末条助手行 00:08:11.6 完成 | 00:08:12.597 `completed` | 1.0s |
| E7 | Mac | 后台 `sleep 120`，单片 | 00:10:28.9 | 末条助手行 00:12:40.621 完成 | 00:12:42.424 `completed` | 1.8s；等后台的 60 秒里 hub→桌面独占 RPC 29 次（问题 3） |

hub 日志（容器 `zcode-bridge-hub`，UTC）：

```
15:47:42.018 [feed] create session=384a4ed6 …
15:51:45.738 [wait] op=op_0ae5a00e… budget=240000ms status=working timed_out=true elapsed=240025ms result_at=-
15:52:46.964 [wait] op=op_0ae5a00e… budget=240000ms status=completed timed_out=false elapsed=61080ms result_at=1797004366938
15:53:47.588 [feed] evict session=384a4ed6 … reason=idle-expired        ← 等待结束后闲置满 60 秒才回收
15:57:45.638 [upstream] 慢任务 priority=20 concurrent=false limit=20000ms ran=15214ms ok=true
15:57:45.663 [wait] op=op_ad920791… status=completed timed_out=false elapsed=141869ms result_at=1797004665638
16:01:45.019 [upstream] 慢任务 priority=20 concurrent=false limit=20000ms ran=20001ms ok=false
16:01:54.870 [wait] op=op_c464470a… status=cancelled timed_out=false elapsed=141118ms result_at=1797004914845
```

E7 期间（等后台、零帧）hub 观察面 `queue.byTarget[Mac].timing.recent` 的独占任务：`at=1797005491447 ranMs=1359`、`1797005493606 ranMs=1349`、`1797005495755 ranMs=1260`……到 `1797005550375 ranMs=1379`，60 秒内 29 条，相邻间隔约 2.1 秒。同一时间段 `waitFeeds` 里该会话的帧数停在 7。

E2 的回执节选：

```
status: completed   result.text: 「…已启动后台任务，95 秒后会输出进程链并尝试 kill；若成功，本会话运行时将被终止…」
background: [ {workId: exec_8a181b69…, status: "running", startedAt: 1797004552037, endedAt: null} ]
```

退出后读会话：`phase: completedSuccess`、`activeWorks: []`、`status: idle`。桌面没有把这次退出记成回合中断，因为回合在退出前已经正常结束。

测试设计备注：ZCode 4.2.0 的 harness 不允许前台 `sleep` 25 秒以上（模型侧报「sleep 守卫拦截（≥25s 禁止前台等待）」并改放后台）。需要前台长时间执行时用 `ping -c N 127.0.0.1`（macOS）或 `ping -n N 127.0.0.1`（Windows）；后台任务不受限。

## 三、根因

行号对应 `lib/execution-wait.mjs` 与 `hub/hub-wait-engine.mjs` 在 `fafe169` 的内容。

### 问题 1：等后台期间退出按完成结算

- `settle()`（`lib/execution-wait.mjs:665`）只在 `state === 'cancelled'` 时使用 `entry._runtimeExit`（:671）。等后台期间回合头是 `completedSuccess`，走 `settle('completed')`。
- `holdForBackground(entry._bgView)`（:668）判断在途工作用的是退出之后的权威快照。运行时重启后工作列表已空，于是不拦截，按完成结算。
- 回执里的 `background` 取自 `backgroundHistory`（:1248），是退出前观察到的 `running`。同一份回执里「已完成」和「工作仍在运行」并存。

### 问题 2：退出后的结算依赖一次桌面 RPC

- 结算前要先 `readHistory`（`hub/hub-wait-engine.mjs:90`，单次上限 `WAIT_READ_HISTORY_TIMEOUT_MS = 20_000`）。
- 循环顶只在每轮开头检查退出事件（`exitRecent`，`lib/execution-wait.mjs:756`）。E3 里 00:01:24–25 先到的是两帧其它事件，引擎随即发出读取；退出事件在读取期间到达，要等读取 00:01:45.0 超时返回后才被看到，再读一次、分类，00:01:54.8 才返回。E2 同理（读取 15.2 秒）。
- Windows 桌面在宿主退出后响应快（E5），所以这一段只在 Mac 上暴露。

### 问题 3：等后台的读取节奏

- 订阅存活分支没有睡眠，两轮读取之间只有 `settleCooldownUntil = now() + pollDelay`（:922），而 `pollDelay` 在该分支一直是初始值 `pollStartMs`（800ms，:385）。
- `backgroundPollMs`（15 秒）只在无订阅的轮询分支里赋给 `pollDelay`（:830–831）。
- 该分支里 `readState` 取投影、零 RPC（`hub/hub-wait-engine.mjs:93–97`），所以每轮恰好一次 history 读取，约 1.3 秒。0.8 + 1.3 = 2.1 秒，与 E7 的观测一致。

0.11.5 的最终口径：订阅存活分支与轮询分支按等待态统一冷却——`waiting_on=background/queue` 用 `backgroundPollMs`（15 秒），`deferred` 取 `min(pollDelay, 5s)`，回到回合内恢复原节奏。每轮读取后记录 `status().frames`，冷却期内帧数增长立即放行、不等冷却到点；`waitForChange()` 接退出看门，退出事件一到即唤醒。direct feed 同样暴露 `frames/status()`，与 hub feed 契约一致。受控栈 60 秒零帧窗口 history 读取 4 次；来帧后 3 秒内结算，R18-3 的三个回执不变。

### 未定位项：跨分片的完成结算

E1 的终结发生在第 2 片，片首就处于等后台；续接回合里先有一条 `Read` 工具行、再有一条文本行。E7 是单片、续接回合只有一条文本行，1.8 秒结算。差异来自哪里没有证据，现有日志看不到每轮读取与分类的耗时。

## 四、修复要求

### R31-1 等后台期间运行时退出按中断结算（必须）

- 引擎观察到运行时退出事件（`exitedAt ≥ input_created`）时，如果按「退出前最后一次观察」本操作仍有在途工作（`waiting_on === 'background'`，或本操作名下的工作 `status === 'running'`，或 `resultPending` 且未被助手行消费），结算为 `cancelled`，`last_error.code = runtime-interrupted`，带 `exitCode` / `cause` / `exitedAt`（有则带）。
- 回执列出被中断的工作：`last_error.works`，每项含 `workId`、`kind`、`title`、`startedAt`。`result` 仍是中断前的最后一条助手输出。
- 判断在途工作只认退出前的观察，不认重启后的权威快照。重启后的运行时已经丢掉工作列表，不能据此认为「没有在途工作」。
- 例外：退出事件到达后，有界读取（见 R31-2 的上限）证明本任务的续接回合已完成、在途工作都已结束并被消费，才结算 `completed`。读取在上限内证明不了，按中断结算。
- 回合进行中退出（E3、E5 的形态）保持现有口径。
- 引擎是 hub 面与 direct 共用的，两处都要生效。

### R31-2 退出事件后的结算不等慢 RPC（必须）

- 退出事件到达时如果有一次读取在途，立即放弃这次读取（迟到结果不采用），转入结算。
- 退出事件之后的 `readHistory` 单独设短上限（建议 3 秒，可配置），不沿用 20 秒。超时或失败就用已有信息结算：事件里的 `exitCode` / `cause` / `exitedAt`、投影里的相位、最近一次读到的助手输出；回执带 `result_partial: true`。
- 正常读取的 20 秒上限不变。
- 回执增加 `settle_path`（`exit-event` / `projection` / `history`），便于事后对账。

### R31-3 等后台期间的读取节奏（必须）

- 订阅存活分支里，`waiting_on` 为 `background` 或 `queue` 时，两次读取之间没有新帧的冷却取 `backgroundPollMs`（15 秒），与无订阅分支一致。
- 有新帧就放行：上一轮读取之后帧数前进过，或投影变了，不等待冷却直接进入读取与分类。续接回合起止都必须即时响应。
- 不变量：
  - 等后台且零帧：每个操作对桌面的 history 读取不超过每 15 秒 1 次。
  - 续接回合末条助手行完成后 3 秒内结算。
  - R18-3 的三个回执保持：`resultPending` 超过 `backgroundConsumeMs` 未消费 → `stalled`；等后台超过 `backgroundMaxMs` → `checkpoint: background-running`；回到回合内后读取节奏恢复原值。
- 回合进行中、投影说仍在跑时读取为 0（R29-1 口径）保持。

### R31-4 跨分片的完成结算时延（必须，先定位再修）

- 给 `drive()` 加追踪开关（环境变量 `ZCODE_WAIT_TRACE=1`，默认关闭）：每轮记录读取开始与结束（毫秒）、分类结论、冷却等待时长、被 `blocked` 的原因（含 R26 的归属检查）、分类上限超时。输出到 stderr，前缀 `[wait-trace] op=<id>`。
- 用它复现 E1：后台任务不短于 250 秒、跨 240 秒分片、续接回合里先有一次工具调用再一次文本回复。定位 20 秒花在哪一步。
- 修复后 E1 形态连续 3 次都在末条助手行完成后 5 秒内结算，E7 形态连续 3 次在 3 秒内。

### R31-5 测试补位（必须）

沿用 `test/r30-feed-lease.test.mjs` 的受控栈（阈值可注入），新增：

1. 回合已结束、本操作有后台工作在跑 → 运行时退出事件 → `cancelled` + `runtime-interrupted` + `last_error.works`，同一片内，事件后 5 秒内。
2. 后台工作已结束、续接回合已完成 → 之后退出事件 → `completed`。
3. 回合进行中退出，且此时有一次读取挂住 20 秒不返回 → 事件后 5 秒内结算，挂住的读取被放弃。
4. 退出后的 `readHistory` 超过短上限 → 仍按事件结算，`result_partial: true`。
5. 订阅存活、等后台、60 秒零帧 → history 读取不超过 4 次；期间来帧 → 立即读取并结算。
6. 冷却期间来帧 → 不等冷却。

R29-1 六项、R30-3 五组与全量 `npm test` 保持通过。

### R31-6 文档与工具描述（应该）

- `zcode_wait` 的工具描述写明：等后台期间运行时退出 → `cancelled` + `runtime-interrupted`；`last_error.works`、`result_partial`、`settle_path` 的含义。
- 设计说明里「等后台期间的读取节奏」一节按 R31-3 的最终口径写；`docs/WAIT-INTERRUPT-R29-20261210.md`、`docs/WAIT-SUBSCRIPTION-LEASE-R30-20261211.md` 里涉及结算时延与读取节奏的句子同步。
- 结算时延的数字以验收记录里的实测为准，文档不写没有实测支撑的上限。

### 交付

- 版本号 0.11.5，按 R31-1 至 R31-6 分条提交，提交信息写清根因；不 push、不部署。
- 目标测试与全量 `npm test` 的结果、逐项清单、提交哈希。
- R31-4 如果追踪后确认 20 秒来自桌面侧而不是引擎，把证据写进交付说明，不硬改。

## 五、验收标准

验收方用 Codex 原生工具（`zcode_send_message` → 单次 `zcode_wait`）在 Mac 与 Windows 真机上做，终结事件都在挂等开始 90 秒之后：

1. 等后台期间结束本会话的运行时 → 5 秒内 `cancelled` + `runtime-interrupted` + `last_error.works`。
2. 前台回合进行中结束本会话的运行时 → 5 秒内 `cancelled` + `runtime-interrupted`。Mac 上桌面退出后 RPC 变慢时同样成立。
3. 后台任务 120 秒、期间零帧：hub 观察面里该设备的独占 RPC 增量不超过 10；末条助手行完成后 3 秒内 `completed`。
4. 后台任务不短于 250 秒、跨分片：连续 3 次在末条助手行完成后 5 秒内 `completed`，调用方只见一次返回。
5. 中断结算后同会话发新任务 → 同一次等待里 `completed`。
6. R31-5 六项、R29-1、R30-3 与独立全量 `npm test` 通过。
7. hub 部署 0.11.5 后，1–5 在原生路径上复测通过。

## 六、复现步骤

Mac（会话工作区 `/tmp/r29-accept-ws-20261211`，会话结束的是自己的 `zcode-cli`）：

- 等后台期间退出：发「把下面这条命令放到后台执行：`sleep 95; p=$$; found=""; while [ "$p" -gt 1 ]; do set -- $(ps -o pid=,ppid=,comm= -p "$p" 2>/dev/null | head -1); [ -z "$1" ] && break; case "$3" in zcode-cli) found="$1"; break;; esac; p="$2"; done; [ -n "$found" ] && kill -9 "$found"`」，挂等。回合先结束，95 秒后命令结束运行时。
- 前台回合中退出：把同一行的 `sleep 95` 换成 `ping -c 95 127.0.0.1 >/dev/null 2>&1`，要求前台执行、超时设 300000 毫秒。
- 等后台的读取节奏：后台 `sleep 120`，用 `GET /v1/admin/observe` 的 `queue.byTarget[<目标>].timing.recent` 与 `waitFeeds` 每 5 秒采样。

Windows（工作区 `C:\Users\admin\Desktop\ydt\crash-repro-20261210`，会话结束的是自己进程链上的 `zcode-runtime-host.exe`）：让会话先只读核对进程链与归属，再在前台执行 `ping -n 96 127.0.0.1 | Out-Null`，然后 `Stop-Process -Id <宿主PID> -Force`。核对条件写成「宿主在当前 shell 的进程链上，且它下面名字是 `ZCode.exe`、命令行含 `app-server` 的进程恰好一个」；`conhost`、`__zcode-plugin-host`、插件自带的 MCP 服务进程都属于该 app-server，不算别的进程。

## 七、落地与实测（0.11.5）

- 等后台期间退出按 `cancelled + runtime-interrupted` 结算，回执带 `last_error.works`；受控栈退出事件到返回：等后台 43ms、前台运行中 70ms。
- 退出看门放弃在途读取，退出后 `readHistory` 短上限默认 3 秒（`ZCODE_WAIT_EXIT_READ_MS`）；超时或失败按投影/事件结算并标 `result_partial=true`，回执带 `settle_path`。
- 等后台/排队且零帧的读取冷却 15 秒（订阅存活与轮询分支一致），来帧即放行；受控 60 秒零帧窗口 history 读取 4 次，来帧后 3 秒内结算。
- `ZCODE_WAIT_TRACE=1` 在 stderr 输出 `[wait-trace] op=<id>` 的读取起止、分类结论、冷却、blocked 原因（含 R26）、分类 cap 超时；受控 E1 形态（跨片、后台 ≥250 秒、续接回合先工具行再文本行）连续三次 58/74/62ms。真机跨片时延由验收方按该追踪开关定位。
- 受控目标测试串行 21/21：R29-1 六项、R30 九组、R31-5 六条；独立全量 `npm test` 432/432。
- 分片预算到点由 `wait` 侧显式冲刷进展再渲染，扫描面指纹始终跟得上最后一次读取。

## 八、验收记录（第一轮，2026-12-12 03:31–04:25，`main=4d779c5`）

代码 `main=4d779c5`（0.11.5）。验收方独立全量 `npm test` 432/432，`NPM_TEST_EXIT=0`。hub 03:54 部署 0.11.5（preflight、rsync、deploy.sh、healthz、release-cleanup 全过），容器环境带 `ZCODE_WAIT_TRACE=1`。下表全部在部署之后用 Codex 原生工具（`zcode_send_message(wait_seconds: 0)` → 单次 `zcode_wait`）测得，时间为北京时间。

| 编号 | 设备 | 场景 | 终结事件 | 等待结果 | 终结后耗时 | 结论 |
|---|---|---|---|---|---|---|
| V1 | Mac | 后台 `sleep 120`，单片 | 末条助手行 03:56:56.130 完成 | 03:56:58.449 `completed` | 2.3s | 通过 |
| V2 | Mac | 等后台的读取节奏（V1 期间） | — | 引擎每 16.4 秒读一次；Mac 设备 101 秒内独占 RPC 共 7 次 | — | 通过 |
| V3 | Mac | 后台 `sleep 260`，跨 240 秒分片，三次 | 末条助手行完成后 | `completed`，三次分别 2.20s / 2.42s / 1.96s，每次两片共约 269 秒 | ≤2.42s | 通过 |
| V4 | Mac | 回合已结束、后台工作在跑，结束本会话 `zcode-cli` | 04:13:46.140 退出事件 | `cancelled` + `runtime-interrupted` + `last_error.works`，`settle_path: projection`，`result_partial: true` | 3.15s | 通过 |
| V5 | Mac | V4 之后同会话发新任务 | 末条助手行 04:14:13.9 完成 | `completed` | 等待开始时已完成 | 通过 |
| V6 | Mac | 前台 `ping -c 95` 进行中结束本会话 `zcode-cli` | 04:16:07.906 退出事件 | `cancelled` + `runtime-interrupted` | 10.6s | 不通过（见 R31-2a） |
| V7 | Windows | 前台回合进行中结束本会话的 `zcode-runtime-host.exe` | 04:20:23.740 退出事件 | `cancelled` + `runtime-interrupted`，`settle_path: projection`，`result_partial: true` | 3.34s | 通过 |
| V8 | Windows | V7 之后同会话发新任务 | 末条助手行 04:20:44.8 完成 | 04:20:46.169 `completed` | 1.4s | 通过 |
| V9 | Windows | 回合已结束、后台工作在跑，结束本会话的宿主 | 04:23:01.312 退出事件 | `cancelled` + `runtime-interrupted` + `last_error.works` | 3.35s | 通过 |
| V10 | Windows | V9 之后同会话发新任务 | — | `completed` | — | 通过 |

V3 的追踪（节选，`[wait-trace]`）：第一片在等后台里每 16.5 秒读一次，240 秒到点回 `working`；第二片开始 1.5 秒读到仍在等后台，冷却 15 秒；续接回合的帧到达后冷却只等了 1.9 秒就放行，读取 1.7 秒、分类落定。

```
[wait-trace] op=op_7e18969a… t=240000ms cooldown ms=2653 planned=2653 frames=18
[wait] op=op_7e18969a… budget=240000ms status=working timed_out=true elapsed=240023ms result_at=-
[wait-trace] op=op_7e18969a… t=2ms read-start kind=normal timeoutMs=239999
[wait-trace] op=op_7e18969a… t=20065ms cooldown ms=1931 planned=14999 frames=18
[wait-trace] op=op_7e18969a… t=26569ms read-start kind=normal timeoutMs=213431
[wait-trace] op=op_7e18969a… t=28249ms classify path=loop ms=1 cap=2000 verdict=settled source=subscription
[wait] op=op_7e18969a… budget=240000ms status=completed timed_out=false elapsed=28301ms result_at=1797019327905
```

V4 的追踪：退出事件 152 毫秒后被认领，退出后的读取按 3 秒短上限超时，随即按退出前的投影结算。

```
[wait-trace] op=op_dd4b68fe… t=95056ms cooldown ms=14960 planned=14999 frames=51
[wait-trace] op=op_dd4b68fe… t=95058ms read-start kind=exit timeoutMs=3000
[wait-trace] op=op_dd4b68fe… t=98058ms read-end kind=exit ms=3000 result=timeout
[wait] op=op_dd4b68fe… status=cancelled timed_out=false elapsed=98102ms result_at=1797020029293 settle_path=projection partial=true
```

V6 的追踪：退出事件 128 毫秒后被认领，但证据不具决定性，退出后的读取连做三次（超时、超时、第三次成功）才分类落定。

```
[wait-trace] op=op_adc90eea… t=97128ms read-start kind=exit timeoutMs=3000
[wait-trace] op=op_adc90eea… t=100128ms read-end kind=exit ms=3000 result=timeout
[wait-trace] op=op_adc90eea… t=100930ms read-start kind=exit timeoutMs=3000
[wait-trace] op=op_adc90eea… t=103930ms read-end kind=exit ms=3000 result=timeout
[wait-trace] op=op_adc90eea… t=105291ms read-start kind=exit timeoutMs=3000
[wait-trace] op=op_adc90eea… t=107591ms read-end kind=exit ms=2300 result=ok rows=60
[wait-trace] op=op_adc90eea… t=107617ms classify path=after-exit verdict=settled source=subscription r26=false
[wait] op=op_adc90eea… status=cancelled timed_out=false elapsed=107663ms result_at=1797020178523
```

V6 这一轮驱动从头到尾没有读过历史：等待开始时回合已经在跑，门控按投影等帧，零读取。回执里也没有 `settle_path`。

纯 direct 传输（不带 hub 配置的独立 `ZCODE_REMOTE_HOME`）在 Mac 真机上的情况单列：修复前的代码（`fafe169`）等后台时挂满 240 秒不结算；0.11.5 在 15 秒冷却后的第一次读取瞬间失败，连失三次回 `unknown` / `upstream-unreachable`（23.8 秒）。另外两次纯 direct 的 `zcode_send_message` 回了 `device-offline` / `upstream-reconnecting`，但消息实际已送达并执行。这三项没有定位，不在本轮结论内，见第十节。

## 九、返工要求 R31-2a（已落地：`62ed2b3`、`0909be4`）

### 现象

Mac 上前台回合进行中运行时退出，结论正确但要 10.6 秒才返回（V6）。同一形态在 Windows 上 3.34 秒（V7）。

### 原因

- `captureExitEvidence()` 用 `started = inputFound || entry.input_created != null` 判断本输入是否已经起跑。这两个量都只在读过历史之后才成立。调用方的等待片开始时回合已经在跑，门控按投影等帧、整片零读取，两者都是假。
- `started` 为假时投影分支直接返回 `unknown`（“本输入尚未进入历史时不做结论”）。可这里输入早已被受理、回合也已被门控看到在跑。
- `settleAfterExit()` 对 `unknown` 只能去读历史：读取超时算 `readFailed`，退避后重试，直到第三次读成功才走 `classifyAfterExit()`。运行时刚退出时桌面恰好不响应，于是 3 秒 + 3 秒 + 2.3 秒。
- 追踪确认这一形态下退出前的快照是 `{"phase":"completedInterrupted","running":false}` 或 `{"phase":"running","running":true}`：`started` 为真时证据就是 `interrupted`。同一轮里 `ended` 的判据原是 `_sawLivePhase || 静默戳`，“见过运行中”不足以证明完成，返工改成只认正面证据。

### 要求

1. “本输入是否起跑”改用不依赖本轮读取的事实：句柄已确认受理（发送回执 accepted），且门控见过本次回合在运行（`_sawLivePhase`），即视为已起跑。排队中、尚未送达的句柄仍然不做结论。
2. 退出前的观察不足以证明回合已完成时，按中断结算。`ended` 只在正面证据下成立：本次回合结束后读到过成功相位，或输出行静默确认。见过运行中、随后工作列表清空而末条助手行未完成，属于被中断。
3. 证据具决定性时，退出后的读取超时就直接结算，不重试。只有证据确实不足（排队中、尚未起跑）才沿用读取与重试。
4. 所有 `runtime-interrupted` 回执都带 `settle_path`，包括经分类落定的那一类。
5. 受控测试补一条：等待开始时回合已在运行（本轮不读历史）→ 运行时退出、退出后的读取挂住 → 5 秒内 `cancelled` + `runtime-interrupted`，`settle_path` 为 `projection` 或 `exit-event`，`result_partial: true`。R31-5 六条、R29-1、R30-3 与全量 `npm test` 保持通过。

### 验收

Mac 原生路径重做 V6：退出事件到返回不超过 5 秒，回执 `cancelled` + `runtime-interrupted` + `settle_path`。V4、V7、V9 各复测一次保持通过。

## 十、遗留

纯 direct 传输在 Mac 真机上的三项现象，均未定位：

- 修复前的代码（`fafe169`）等后台时挂满 240 秒不结算。
- 0.11.5 等后台 15 秒冷却后的第一次 history 读取瞬间失败，连失三次回 `unknown` / `upstream-unreachable`。
- `zcode_send_message` 回 `device-offline` / `upstream-reconnecting`，但消息实际已送达并执行，且没有返回 `operation_id`。

复现环境：`ZCODE_REMOTE_HOME` 指向只含 `auth.json`、`codex-token`、`config.json`、`phone-token` 的独立目录，`--transport direct`，`ZCODE_WAIT_TRACE=1`。日常配置走 hub 传输，不受这三项影响。

## 十一、R31-2a 落地（0.11.5）

- 起跑事实取 `confirmed` 受理 + 门控见过本次回合在运行，或本操作留下过在途工作/回合结束锚点；排队中、尚未送达的句柄仍不做结论。零读取的等待片不再依赖 `inputFound/input_created`。
- `ended` 只认正面证据：本次回合结束后的成功相位，或输出行静默确认。受控追踪对这一形态给出 `started=true`、`projection={"phase":"completedInterrupted","running":false,"works":0,"held":false,"interrupted":true}`、`ended_positive=false`，按 interrupted 结算。
- 证据具决定性（held / interrupted / ended）时，退出后的读取超时即按证据结算，不重试；证据不足的排队/未起跑仍走读取与退避。`ZCODE_WAIT_TRACE=1` 新增 `exit-evidence` 行输出相位、工作列表、起跑事实与 ended 判据，并有 `settle-exit decisive=true`。
- 所有 `runtime-interrupted` 回执都带 `settle_path`：权威投影留底为 `projection`，只有引擎观察或退出事件为 `exit-event`，退出后读取成功为 `history`；经分类落定的一类同样带。
- 受控新增「等待开始时回合已在运行、本轮零读取 → 运行时退出、退出后读取挂住」一条：5 秒内 `cancelled + runtime-interrupted`，`settle_path=projection`，`result_partial=true`。目标串行 22/22（R31 七条、R29-1 六项、R30 九组），独立全量 `npm test` 433/433。

## 十二、验收记录（R31-2a 返工后，2026-12-12 05:12–05:36）

代码 `main=0909be4`。验收方独立全量 `npm test` 433/433，`NPM_TEST_EXIT=0`。hub 05:12 同版本号强制重部署（`upgrade --yes --force`），下表全部在部署之后用 Codex 原生工具测得。

| 编号 | 设备 | 场景 | 终结事件 | 等待结果 | 终结后耗时 | 结论 |
|---|---|---|---|---|---|---|
| F1 | Mac | 前台 `ping -c 95` 进行中结束本会话 `zcode-cli`（重做 V6） | 05:32:00.645 退出事件 | `cancelled` + `runtime-interrupted`，`settle_path: projection`，`result_partial: true` | 3.15s | 通过 |
| F2 | Mac | 回合已结束、后台工作在跑，结束本会话 `zcode-cli`（复测 V4） | 05:34:06.489 退出事件 | `cancelled` + `runtime-interrupted` + `last_error.works` | 3.15s | 通过 |
| F3 | Mac | 第一回合成功结束后进等后台，续接回合里前台执行时结束本会话 `zcode-cli` | 05:35:36.297 退出事件 | `cancelled` + `runtime-interrupted` + `last_error.works` | 3.14s | 通过 |
| F4 | Mac | 中断后同会话发新任务 | — | `completed` | — | 通过 |
| F5 | Windows | 前台回合进行中结束本会话的宿主（复测 V7） | 05:14:36.454 退出事件 | `cancelled` + `runtime-interrupted`，`settle_path: history` | 3.05s | 通过 |
| F6 | Windows | 回合已结束、后台工作在跑，结束本会话的宿主（复测 V9） | 05:16:43.614 退出事件 | `cancelled` + `runtime-interrupted` + `last_error.works` | 3.11s | 通过 |
| F7 | Windows | 中断后同会话发新任务 | — | `completed` | — | 通过 |

F1 的追踪：证据在退出事件后立刻判定为运行中被中断、具决定性；退出后的读取只做一次，按 3 秒短上限超时后直接按投影结算。

```
[wait-trace] op=op_dee3397f… t=97958ms exit-evidence state=interrupted source=projection started=true works=0 projection={"phase":"running","running":true,"works":0,"held":false,"interrupted":false} …
[wait-trace] op=op_dee3397f… t=97958ms settle-exit evidence=interrupted source=projection decisive=true
[wait-trace] op=op_dee3397f… t=97958ms read-start kind=exit timeoutMs=3000
[wait-trace] op=op_dee3397f… t=100959ms read-end kind=exit ms=3001 result=timeout
[wait] op=op_dee3397f… status=cancelled timed_out=false elapsed=100999ms result_at=1797024723798 settle_path=projection partial=true
```

第五节的验收标准逐项对应：1 由 F2、F6 满足；2 由 F1、F5 满足；3 由 V1、V2 满足；4 由 V3 满足；5 由 F4、F7 满足；6 由独立全量与开发侧目标测试 22/22 满足；7 由本轮全部在部署后测得满足。

### 观察（不影响结论）

- F3 的追踪里 `ended_positive=true`：第一回合的成功相位标记在续接回合重新跑起来后没有清掉。这次靠在途工作与运行中的判定排在前面兜住了，真机上退出前的快照也带 `running: true`。加固方向：门控再次看到运行中时清掉该标记，让 `ended` 的正面证据只属于退出前的最后一个回合。
- F3 的 `last_error.works` 列的是已经结束的后台工作（`Sleep 20 seconds then print go marker`）。续接回合进行中引擎不读历史，消费判定用的还是上一轮的窗口。清单是尽力而为，结论不受影响。

### hub 追踪开关

`/opt/zcode-bridge/hub/.env` 加一行 `ZCODE_WAIT_TRACE=1`，执行 `docker compose -f hub/compose.yml up -d` 重建容器；日志按 `[wait-trace] op=<句柄>` 过滤，事件有 `read-start` / `read-end` / `classify` / `cooldown` / `exit-evidence` / `settle-exit`。用完删掉这一行再重建。本轮验收结束时（05:36）已关闭。
