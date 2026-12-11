# R29（0.11.0）验收清单与复现步骤

验收方：Codex。开发会话：`sess_c93f6c07-21ae-4b40-8288-70f1eccb6841`（2026-12-10 22:17 开始执行 R29）。本文是验收方的工作清单：进度、复现步骤、判定标准。设计说明见开发侧的 `docs/WAIT-INTERRUPT-R29-20261210.md`（R29-1）与 `docs/DEFERRED-RELIABILITY-R29-20261210.md`（R29-0）。

## 验收结论（2026-12-11 20:20）

| 项 | 内容 | 状态 |
|---|---|---|
| R29-0 | 手机排队派发可靠性：瞬时失败退避重试并对账防重复，永久失败可见、可重发 | 通过（`b157987`、`9bef7b1`；手机页排队、失败项可见可重发、Codex 排队均实测） |
| R29-1 | zcode_wait 识别「后台运行时异常中断」，订阅驱动终态 | **不通过**：终结事件发生在等待开始 60s 之后时，当前等待片收不到终态，Mac 与 Windows 均复现；等待开始 60s 内终结的路径 Mac 通过（`9327a58`，退出事件后 154ms 结算）。缺陷与修复要求见 `docs/WAIT-FEED-LEASE-R30-20261211.md` |
| R29-3 | Goal 工具：stale revision、clear 的 goal-busy、goal_get 只读 | 通过（`dc49b44`、`cc0bf30`、`41e91c8`；Mac 真机持续输出中连续 5 次暂停与恢复全部成功） |
| R29-2 | permission 类待答可见、可处理、默认完全访问 | 通过（`14438ae`；受控 4/4 与代码范围核对）；build 会话真机待 Windows 上线 |
| R29-4 | 发送回执三态（send-unconfirmed + command_id + 对账） | 通过（`fccc0e2`；受控 3/3） |
| R29-5 | hub→桌面上游状态与重连 | 通过（`3621f88`；状态字段与首读耗时实测） |
| R29-6 | 排队位置、浮层轮询、UI 用例 | 通过（`50a857d`、`bd4b612`；位置登记即有值、取消后即时重排实测） |
| 收尾 | 全量 npm test、交付清单 | 开发侧 409/409；验收方独立复跑：0.11.0 400/400（906s）、0.11.1 403/403（921s）、0.11.2 409/409（932s）、0.11.3 417/417（932s） |

部署在验收通过后由验收方执行：`ZCODE_ALLOW_HUB_DEPLOY=1 node bin/zcode-remote.mjs upgrade --yes`（hub 0.10.0 → 0.11.0）。

## 一、后台运行时异常中断的漏报（R29-1）

### 故障事实

- 现象：ZCode 桌面的后台运行时异常退出后，界面显示「后台运行时异常退出。正在运行的任务和子代理已中断。」，会话快照 `phase=completedInterrupted`，但历史末条助手行的 `completed` 一直为空；修复前 `zcode_wait` 持续返回「执行中」，直到挂满预算（实测 4 分钟返回「执行中」，线上会挂到 3 小时上限）。
- 修复前的根因：`lib/execution-wait.mjs` 的 `quiescenceStamp` 只在末条是已完成的助手消息时给出稳定戳，权威状态读取要等稳定戳连续若干次才触发；中断后末条永远不会完成，所以状态读取一次都不发生。
- 原始触发命令不能稳定复现：nginx 管道、ping 管道等八种形态都正常返回 124。原始那次崩溃由谁发出终止，仍未查明。

### 复现步骤（真机）

Windows 桌面 4.2.0 与 Mac 各做一遍。Windows 用 `--device dev_556bb94e40924aa51f3cb98e49eafcf1adaa5f45221ecb37baf8baf9e459bed3` 指定设备。

1. 用 Bridge 新建一次性会话（`zcode_create_session`），工作目录用一次性目录，模型用 `opencode-go-messages/deepseek-v4.1-flash`。
2. `zcode_send_message`（`wait_seconds: 0`）下达故障注入任务，保存回执的 `operation_id`：
   - Windows：让会话用 Bash 查出自己的进程链，确认 agent app-server（`ZCode.exe`）的父进程是本会话的运行时宿主 `zcode-runtime-host.exe`，然后结束这个宿主进程；除这一步外不做任何别的事，所有读写限定在一次性目录内。
   - Mac：同样先查进程链（`ps -axo pid,ppid,command`），找出本会话 agent app-server 的运行时宿主进程再结束；进程名以实测为准，先只读确认再结束。
3. `zcode_wait(operation_id, timeout_ms: 10800000)`。

### 判定标准

1. 结束宿主进程后 15 秒内 `zcode_wait` 返回终态（cancelled 或 failed），带 `last_error.code=runtime-interrupted`，并带中断前的最后输出。
2. 长静默的活任务（前台 `sleep 600`）保持 working，不误报。
3. 中断后发新任务：旧句柄终态不变，新句柄 completed。
4. 挂等中重启 hub：自动恢复，最终 completed。
5. 同会话 5 个 waiter + 手机页：上游订阅 1 份；静默 5 分钟内 hub→桌面的 history/state 读取 0 次。
6. direct 传输下第 1、2 条同样通过。
7. 受控夹具覆盖 1–5（`test/r29-wait-interrupt.test.mjs`）。

### 修复前的实测时间线（2026-12-10，Windows 4.2.0）

| 时间 | 事件 |
|---|---|
| 20:55:04 | 注入命令送达，会话开始执行 |
| 约 20:55:35 | 宿主进程被结束（PID 13140），运行时崩溃并被宿主重新拉起 |
| 约 20:59:05 | `zcode_wait` 到 4 分钟上限，仍返回「执行中」 |
| 20:59:47 | 读会话，状态已是「已中断」 |

## 二、其余各项的验收方法

| 项 | 验收方法 |
|---|---|
| R29-0 | 读 `b157987` 的重试分类与对账；受控夹具：首次派发被拒、第二次成功 → 只执行一次；永久拒绝 → 页面命令台账 failed + 浮层显示失败项与原因。真机：手机页排队一条 → 会话空闲后送达并收到回复 |
| R29-2 | 由 ZCode 自己的「应用控制」入口建的会话是 build 模式（4.2.0：`Only client callers can choose a mode`，`packages/services/src/app-control/execution.ts:297`）。在这种会话里触发一次工具审批 → `zcode_wait` 返回 input_required(permission) → 默认自动批准后继续并 completed；Bridge 自建会话保持无审批（已实测：写文件、起 nginx、结束进程全程不弹审批）。接管路径实测一次 |
| R29-3 | Windows 4.2.0：流式输出中的 active Goal 上直接 `zcode_goal_pause` 一次成功；设 Goal → 运行中 Stop → 排队一条输入 → `zcode_goal_clear` → 队列自动发出；`zcode_goal_get` 前后协作模式不变，回执带 workspace |
| R29-4 | 受控代理注入「请求已转发、响应被掐」→ 回执 send-unconfirmed 且带 command_id，对账后确认已执行、不重复发送；CLI 与 MCP 同口径 |
| R29-5 | status 如实反映在线、重连中、离线；模拟上游静默断开的受控测试；真机观察空闲后首次调用的耗时 |
| R29-6 | 排队回执的 queue_position 登记即有值；浮层关闭且队列为空时 60 秒内 0 次 hub-queue 请求；取消后剩余项位置标签即时更新；UI 用例：390×844 与 1280×860 下发送键中心点命中的是发送键 |

## 三、验收注意事项

- 开发会话运行期间不在本机跑 `npm test`：受控栈使用固定端口，并与开发侧的测试争抢负载。全量测试在开发会话结束后由验收方独立复跑。
- 单个等待句柄自创建起最长追踪 3 小时，超时转 `unknown/stale`，续等无效。R29 这轮就超过了：原句柄 `op_1f400f41570ea129e180635f` 已 stale，任务仍在运行。处理办法是用 `mode=queue` 排队一条后续消息取新句柄；「超过 3 小时的任务无法一次挂到完成」本身是需要反馈的问题。
- Windows 上留有三个一次性会话（ZCode 自己开的两个、验收方开的一个），验收后归档。
- 每次验收操作后用 `zcode_read_session` 或 `zcode_goal_get` 读回确认，不凭回执推断。

## 四、验收记录（2026-12-11 03:37–04:05）

hub 0.11.0 于 03:40 部署（preflight、rsync、deploy.sh、healthz、release-cleanup 全过）。真机客户端是用仓库当前代码起的 stdio MCP 子进程（`node bin/zcode-remote.mjs mcp`）；本对话里常驻的 MCP 进程仍是 0.10.0 的客户端代码，只用作对照。

**R29-1 运行时中断（Mac 桌面 4.2.0，hub 路径）**

- 一次性会话 `sess_9a6fa67b-95df-4ad8-8d2f-569f8903f4ed`（工作区 `/tmp/r29-accept-ws-20261211`）。任务：沿自己的父进程链找到 `zcode-cli` 并结束它。
- 03:43:27 送达（`op_fd91a18ccd06189d53f9eb6d`），03:43:32 开始等待；03:43:41.308 运行时退出事件，03:43:41.462 结算：`status=cancelled`、`verdict_source=subscription`、`last_error.code=runtime-interrupted`，距退出事件 154ms。
- 中断后读会话正常；新任务 `op_73f087364347877af3262ccf` → `completed`（`RECOVERED_OK_2`）；旧句柄仍是 `cancelled/runtime-interrupted`。
- `--transport direct` 省略 mode 的句柄经 hub 代理等待：同样 `cancelled/runtime-interrupted`，126ms。纯直连（`mode=send`）返回 `terminal-replaced`：hub 常驻时占用同一桌面的单终端名额（README 写明的既定行为），纯 direct 路径只有受控夹具覆盖。
- Windows 桌面 4.2.0：验收时设备离线，未测。

**R29-3 Goal 工具**

- `zcode_goal_get` 回执带 `workspace`，走只读路径（`inspectOnly`）。
- 显式过期 revision（10 加伪造 log_epoch）暂停：返回 `goal-not-applied`，ack 为 `status=stale`、`reasonCode=proto.staleRevision`、`revisionAtDecision=148`。
- 省略 revision、目标体持续输出时暂停：仍返回 `goal-not-applied`（快照 revision 192，判定时 193）。
- 原因：`lib/session-service.mjs` 的 `staleAck` 只认 `status === 'failed'` 且 `reasonCode === 'goal-revision-conflict'`；真实桌面回的是 `status=stale` / `proto.staleRevision`，重试分支不触发。
- Stop 后目标读回 `paused`；`mode=queue` 的输入在空闲后以 startNow 送达并完成；`zcode_goal_clear` 受理，读回 `goal: null`。

**R29-0 与 R29-6 手机页排队（生产 hub + Mac 4.2.0）**

- 运行中排队 P1、P2：位置 1、2（source=phone），Codex 角色不可见；浮层列出两项；取消 P1 后 P2 立即显示「队列第 1 位」。
- 占位任务结束后 5.8s 内 P2 送达并收到回复；P1 未出现；队列清空。
- 前一天派发失败的那条输入以「发送失败 · 原因：deferred-send-failed · ZCODE_AGENT_RUNTIME_UNAVAILABLE · 重新发送」显示在浮层里。
- Codex 角色排队回执：`delivery=deferred`、`queue_item.queue_position=1`；空闲后送达，`completed`（`QP_DONE`）。

**R29-2 审批**

- 受控 4/4。代码范围：只对本输入发起的回合生效，只选 allowOnce（其次 allowAlways），仅有 deny 或自定义选项时不处理，落 `input_required`；已批准项写入回执 `auto_approved`。
- build 会话的真机审批链路：验收时 Windows 离线，未测。

**R29-5 状态**

- `/v1/status` 上游字段：`status=online`、`phase=connected`。空闲后的首次读取 2.3–4.0s。

**全量测试**

- 验收方独立复跑：400/400 通过，906.0s。

## 五、验收中发现的问题与处理

1. R29-3：真实桌面的过期 ACK 形状是 `status=stale` / `proto.staleRevision`，实现与夹具只覆盖了 `failed` / `goal-revision-conflict`，流式输出中的暂停在真机上失败。`cc0bf30` 补齐形状识别，`41e91c8` 改为发送前等 revision 安静窗、重发不重读快照、3 秒预算内至多 10 次；0.11.2 真机 5/5 通过。
2. Hub 队列浮层里的失败项只有「重新发送」，没有「忽略」，会长期留在列表里。`6c0e573` 加「忽略」，生产实测通过。
3. 单个句柄自创建起追踪 3 小时后转 `unknown/stale`，任务仍在运行时续等无效。`d175f3a` 改为最后一次有人等待起 3 小时无人续等才过期，受控测试覆盖。
4. `--transport direct` 省略 mode、会话空闲时回执 `delivery=startNow`，但 message 写的是「已由 hub 排队」。`752c21d` 修正，实测回执为「会话空闲，已立即发送（startNow）」。

## 六、部署

- hub 0.10.0 → 0.11.0（03:40），命令 `ZCODE_ALLOW_HUB_DEPLOY=1 node bin/zcode-remote.mjs upgrade --yes`。服务器现有回滚镜像 `zcode-bridge-hub:rollback-20261210-v098`（0.9.8）；系统盘余 1.8G。


## 七、0.11.1 返工复验（2026-12-11 04:43–04:52）

hub 已升到 0.11.1（04:43）。提交：`cc0bf30`、`d175f3a`、`6c0e573`、`cf696e1`、`752c21d`。

| 返工项 | 结果 |
|---|---|
| 1 R29-3 过期 ACK | 部分通过：两种 ACK 形状都能识别，重试耗尽回 `goal-stale-revision` 并带 current；流式输出中的暂停仍不稳定 |
| 2 失败项「忽略」 | 通过：生产浮层里失败项显示「重新发送」「忽略」，点忽略后列表为空 |
| 3 句柄追踪上限 | 受控测试覆盖（`test/wait-track-ttl.test.mjs`）；真机验证需要 3 小时以上，未测 |
| 4 direct 回执文案与 README | 通过：空闲时回执为「会话空闲，已立即发送（startNow）…」 |

R29-3 真机明细（Mac 4.2.0，目标体逐行输出、每行 sleep 1，在持续输出期间暂停）：

| 调用 | 结果 | 耗时 |
|---|---|---|
| 省略 revision | `goal-stale-revision`（重试耗尽） | 6.7s |
| 过期 revision 5 加伪造 log_epoch | accepted，`revision_retries: 1`，读回 paused | 4.9s |
| 省略 revision（第二次） | `goal-stale-revision` | 6.7s |
| 省略 revision（第三次） | `goal-stale-revision` | 6.6s |

四次里一次成功。每次重发的往返约 1.5 秒（重读快照再发命令），目标体两条输出之间的空档约 1 秒，三次重发很难落在空档里。未达「一次调用成功」的判定标准，由 0.11.2 继续返工（见第八节）。

另一个实测事实：目标体运行中 `zcode_goal_clear` 返回 `goal-busy`（先 `zcode_stop_session` 再 clear）。

## 八、0.11.2 复验（2026-12-11 05:21–05:25）

hub 已升到 0.11.2（05:21）。提交：`41e91c8`。

- 源码确认：4.2.0 的 `pauseGoal` / `resumeGoal` 必须带 `baseRevision`（`COMMANDS_REQUIRING_BASE_REVISION`），省略直接拒 `proto.missingBaseRevision`。
- 真机（Mac 4.2.0，目标体逐行输出 200 行、每行 sleep 1，持续输出期间；客户端为仓库当前代码起的 stdio MCP）：

| 调用 | 结果 | 重发次数 | 总耗时 |
|---|---|---|---|
| 暂停 1 | accepted，读回 paused | 2 | 5.4s |
| 恢复 1 | accepted | 无 | 4.7s |
| 暂停 2 | accepted，读回 paused | 4 | 7.0s |
| 恢复 2 | accepted | 无 | 3.9s |
| 暂停 3 | accepted，读回 paused | 0 | 4.5s |
| 恢复 3 | accepted | 无 | 3.7s |
| 暂停 4 | accepted，读回 paused | 0 | 4.1s |
| 恢复 4 | accepted | 无 | 3.9s |
| 暂停 5 | accepted，读回 paused | 2 | 6.1s |
| 恢复 5 | accepted | 无 | 3.8s |

5 次暂停、5 次恢复全部成功。总耗时里约 3 秒是每次调用固有的读取开销（同一会话的单次 `zcode_goal_get` 就要 2.8–3.2 秒），暂停自身的开销 0.9–4.1 秒。

- 收尾：`zcode_stop_session` 后 `zcode_goal_clear` 受理，读回 `goal: null`。

## 九、Windows 实测与 0.11.3（2026-12-11 19:50–20:15）

Windows 设备 04:48 因系统升级重启后于 19:50 上线。一次性会话 `sess_5d2e8a14-6c3b-4f7a-9b81-0c4de2f6a752`，工作区 `C:\Users\admin\Desktop\ydt\crash-repro-20261210`（已存在的目录；工作区目录不存在时 Bash 与 MCP 都起不来，报 `spawn …bash.exe ENOENT`）。

| 场景 | 等待片 | 任务终结 | 结果 |
|---|---|---|---|
| 结束本会话的运行时宿主（PID 16044） | 19:56:20 起 240s | 19:57:47 结束；桌面 19:57:48.70 发出 runtime exited；19:58:04 RPC 读到 completedInterrupted | 20:00:21 耗尽仍 working；20:00:25.87 才结算 cancelled/runtime-interrupted |
| 中断后新任务正常完成 | 20:02:16 起 180s | 回合 20:03:33 完成 | 20:05:16 耗尽仍报后台运行中；再等 153ms completed |

Mac 对照（无崩溃，后台 `sleep 75`）：等待片 20:10:14 起 150s，回合 20:11:59 完成，20:12:44 耗尽仍报后台运行中；再等 191ms completed。

三次共同点：等待片开始 60s 后终结的任务对当前片不可见。根因是 hub 等待引擎回收了仍在使用的会话订阅（`hub/hub-wait-engine.mjs` 的 `evictIdleFeeds`），被回收的句柄仍报告健康。桌面侧事件正常（Windows 桌面日志 `C:\Users\admin\.zcode\v2\logs\2026-12-11.log`：宿主退出后 30ms 内发出 runtime exited）。详见 `docs/WAIT-FEED-LEASE-R30-20261211.md`。

0.11.3（`6840c38`，服务器授权码配对）从 handoff 分支并入，hub 已运行 0.11.3；验收方独立全量 417/417。

## 十、未完成项

- R30-1：在用订阅被闲置回收，修复后按 `docs/WAIT-FEED-LEASE-R30-20261211.md` 第五节重测 R29-1（终结事件须发生在挂等开始 90s 之后），Mac 与 Windows 各做中断、正常完成两项。
- R29-2 的 build 会话审批链路、R29-3 的三项 Windows 真机复验仍未做。
- 纯 direct 传输的中断识别只有受控夹具覆盖（hub 常驻时直连会被单终端名额顶替）。
- 句柄追踪上限的真机验证需要 3 小时以上，只有受控测试。
