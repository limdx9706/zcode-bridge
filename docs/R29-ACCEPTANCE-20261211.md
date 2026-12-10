# R29（0.11.0）验收清单与复现步骤

验收方：Codex。开发会话：`sess_c93f6c07-21ae-4b40-8288-70f1eccb6841`（2026-12-10 22:17 开始执行 R29）。本文是验收方的工作清单：进度、复现步骤、判定标准。设计说明见开发侧的 `docs/WAIT-INTERRUPT-R29-20261210.md`（R29-1）与 `docs/DEFERRED-RELIABILITY-R29-20261210.md`（R29-0）。

## 进度（2026-12-11 01:20）

| 项 | 内容 | 状态 |
|---|---|---|
| R29-0 | 手机排队派发可靠性：瞬时失败退避重试并对账防重复，永久失败可见、可重发 | 已提交 `b157987`、页面构建 `9bef7b1`，待验收 |
| R29-1 | zcode_wait 识别「后台运行时异常中断」，订阅驱动终态 | 已提交 `9327a58`，待验收（最高优先级） |
| R29-3 | Goal 工具：stale revision、clear 的 goal-busy、goal_get 只读 | 开发中 |
| R29-2 | permission 类待答可见、可处理、默认完全访问 | 未开始 |
| R29-4 | 发送回执三态（send-unconfirmed + command_id + 对账） | 未开始 |
| R29-5 | hub→桌面上游状态与重连 | 未开始 |
| R29-6 | 排队位置、浮层轮询、UI 用例 | 未开始 |
| 收尾 | 全量 npm test、交付清单 | 未开始 |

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

## 四、验收记录

验收时填写：每项的实测命令、回执、结论与证据位置。

