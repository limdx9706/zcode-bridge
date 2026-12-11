# R32（0.11.6）：纯 direct 的断线察觉、续等与回执口径

验收方：Codex。调查于 2026-12-12 07:34–07:55（北京时间），代码 `main=0e910b5`（0.11.5），Mac 桌面 4.2.0，hub 0.11.5。起因是 `docs/WAIT-BG-SETTLE-R31-20261212.md` 第十节留下的三项「纯 direct 现象未定位」。开发会话：`sess_c93f6c07-21ae-4b40-8288-70f1eccb6841`。

## 一、结论

1. **三项现象的来源分两类。** 一类来自环境：中继对每台设备只保留一个远控终端，新连接顶掉旧连接。hub 常驻，被顶后立即重连，所以只要 hub 连着同一台设备，纯 direct 的连接 1 秒内必被顶掉（实测 0.91 秒）。上一轮观察时 hub 一直在运行。README 已写明这条约束（「单终端名额……`terminal-replaced` 明确返回、不反抢」），本方案沿用「不反抢」。
2. **只剩 direct 一个终端时，0.11.5 的主链路成立**：send 5.8 秒回句柄，单次 `zcode_wait` 挂 84 秒回 `completed`，空闲连接 35 秒内读取正常。
3. **direct 自身有两个缺陷，单终端加一次顶号即可复现：**
   - 等待期间连接被顶掉，引擎察觉不到。回合运行中被顶，挂满预算才返回，还带着过期的状态；等后台阶段被顶，回 `unknown` 但没说明原因。
   - 连接阶段与发送流程遇到顶号或瞬时离线就立刻失败，回执有四种写法，两条提示语与事实不符，其中 `socket-closed` 是没有提示的裸码。
4. **「消息已送达却报未送达」不成立。** 15 次被顶号的发送里，送达的 2 次都正确返回了句柄，其余 13 次的回执与会话历史一致。R32 把它列为回归要求。

## 二、证据

环境：纯 direct = `--transport direct` 加独立 `ZCODE_REMOTE_HOME`（只含 `auth.json`、`config.json`，没有 `hub.json` 与 `codex-token`），MCP 子进程由仓库代码启动。「顶号器」是 `tools/direct-repro/kicker.mjs`，定时新建一条 direct 终端连接再断开。测试会话 `sess_1e4f2fa7-9c10-4fb9-bd8e-d97e62dabb85`（工作区 `/tmp/r29-accept-ws-20261211`，模型 `wool/hy4flash-free`）。时间为北京时间。

| 编号 | hub | 场景 | 结果 |
|---|---|---|---|
| P1 | 运行 | direct 连接存活探测 | 启动 0.91 秒回 `terminal-replaced`。hub 日志同一秒：`上游连接被动断开（terminal-replaced），第 1 代结束` → `连接上游（第 2 代）` → `已连接` |
| E0 | 运行 | direct 发送 3 次 | 0.93 秒 `terminal-replaced`（带提示）；0.95 秒裸 `socket-closed`；1.73 秒 `upstream-reconnecting`（「消息未送达」）。历史里 0 条送达 |
| E1 | 停止 | 单连接空闲 35 秒，每 15 秒读一次 | 1.2 秒连上；1.8、17.4、33.0 秒三次读取全部成功 |
| E2 | 停止 | 单终端 send → 单次 wait，后台 `sleep 75` | send 5.8 秒回 `operation_id`；wait 84.2 秒 `completed`，结果 `DONE-A`，`verdict_source: subscription` |
| E3 | 停止 | 回合运行中被顶号（07:41:40–47 顶 3 次），后台 `sleep 60` | 任务 07:42:25 完成（`DONE-B`）。wait 到 07:43:52 才回 `working + wait_timed_out`（152.5 秒），回执仍列该后台工作 `running`、`endedAt: null`。追踪：1.5 秒之后零读取 |
| E4 | 停止 | 连续顶号下发送 5 次 | 全部在连接阶段失败（0.7–1.2 秒）：`terminal-replaced` 4 次、裸 `socket-closed` 1 次。0 条送达 |
| E5 | 停止 | 顶号周期约 11 秒，发送 7 次 | 成功 2 次（E5-1、E5-7，均回句柄）；`send-unconfirmed` 加 `command_id` 1 次（E5-2）；`upstream-reconnecting` 4 次（E5-3 到 E5-6，各 2.1 秒）。历史：只有 E5-1、E5-7 送达 |
| E6 | 停止 | 对账 E5-2 的 `command_id` | `send-not-landed`，与历史一致 |
| E6 | 停止 | 等后台阶段被顶号 1 次 | 0.5 秒内 `unknown` / `upstream-unreachable`，`waiting_on: background`，句柄保留 |
| E9 | 停止 | 顶号停止后同句柄续等 2 次（C、B 两个句柄） | 2.6 秒、2.9 秒 `completed`（`DONE-C`、`DONE-B`） |
| E8 | 停止 | 连接断开后每 100 毫秒读中继设备列表 | 断开后约 0.3 秒 `online=false`，0.2–1.1 秒后恢复 `true`，两次。E6 首次发送撞上这个窗口，0.33 秒回 `device-offline`，提示让人去检查桌面端 |
| E7 | 停止 | 顶号器断开后每 500 毫秒读 25 秒 | 50 次读取全是 `online=true`（窗口短，没采到） |

E3 的回执节选：

```
status: working   wait_timed_out: true   elapsed_ms: 150023   verdict_source: subscription
background: [ { … "title": "后台等待 60 秒", "status": "running", "startedAt": 1797032483095, "endedAt": null } ]
message: 等待预算耗尽，执行仍在进行；用同一 operation_id 继续等待（不要重新发送任务）
```

同一时刻会话历史里 `DONE-B` 的完成时间是 1797032545226，比这条回执早 88 秒。

E3 的追踪全文（`ZCODE_WAIT_TRACE=1`）只有三行：

```
[wait-trace] op=op_85b5c2486174b1e5b5469f55 t=3ms read-start kind=normal timeoutMs=149997
[wait-trace] op=op_85b5c2486174b1e5b5469f55 t=1470ms read-end kind=normal ms=1467 result=ok rows=9
[wait-trace] op=op_85b5c2486174b1e5b5469f55 t=1474ms classify path=loop ms=1 cap=2000 verdict=blocked source=subscription blocked_by=state
```

## 三、根因

行号对应 `0e910b5`。

- **A. 单终端名额。** `vendor/codex-mobile-bridge/zcode-official/protocol.mjs:196`：中继发 `KICKED`，本连接以 `terminal-replaced` 结束；`:14` 的注释写明被顶后不得抢回。`hub/upstream.mjs:508` 起：`terminal-replaced` 属可重试错误，hub 首轮立即重连。direct 与 hub 连同一台设备时互相顶号，hub 总是赢。
- **B. direct 订阅的健康判据与连接无关。** `lib/bridge.mjs:95` `healthy: () => Boolean(unsubscribe)`：只要订阅对象存在就算健康，连接断了也不变假；`:110` 的 `waitForChange` 断线时不唤醒。
- **C. 引擎把「订阅存活」当作进展。** `lib/execution-wait.mjs:1069` 取 `feedLive`；`:1121` 投影说仍在跑就 `waitFeedChange`（不超过 5 秒）后回到循环顶，整段零读取；`:1054` 直到预算耗尽才按 `working + wait_timed_out` 返回。B 加 C 是 E3 的成因。
- **D. 读取失败不退避。** `lib/execution-wait.mjs:1189` 起失败计数后直接 `continue`，连接已死时三次读取瞬间失败，回 `unknown / upstream-unreachable`，不带原因。这是 E6 的形态。
- **E. 一条连接挂整个等待。** `lib/bridge.mjs:575` `runDirectWait` 只连一次；连接阶段失败走 `errorResult`（`:255`），只有已知码配提示，`socket-closed` 原样透出。
- **F. 连接层不暴露状态与原因。** `lib/terminal.mjs:9` `withRelay` 不把 `onState` 透传给 `createRelay`；`protocol.mjs:171` 设备列表里 `online` 不为真且未开 `waitForDevice` 时立即抛 `device-offline`，撞上 E8 的抖动窗口就失败。
- **G. 发送前的断线不区分原因。** `lib/session-service.mjs:716` `submitSend`：`send` 之前遇到连接处置一律回 `upstream-reconnecting`，文案「上游连接正在重连」在 direct 下没有对应的重连；`send` 之后回 `send-unconfirmed` 加 `command_id`（R29-4），这部分是对的。

## 四、修复要求

### R32-1 等待期间察觉连接失效（必须）

- `withRelay` 增加可选参数 `onState`，透传给 `createRelay`。vendor `runtime.mjs` 已把它转给 `connectProtocol`，连接状态每次变化都会回调，断开时带 `reason`。
- `environment` 提供连接丢失原因：`connectionLoss()` 返回 `{ reason, at }` 或 `null`，取自协议层 `stop(reason)`。`withRelay` 构造 `environment` 时挂上。
- `createDirectFeed` 的存活判据改为「订阅已建立，且连接仍在」：
  - `healthy()`：订阅存在、`relay.connected === true`、没有收到断开通知。断开原因不分种类。
  - 断开时立即唤醒所有 `waitForChange` 的等待者。
  - 新增 `loss()`：`{ reason, at }` 或 `null`。
- 引擎循环顶见到 `feed.loss()` 有值：不再对这条连接做读取与轮询间隔，直接按失联返回 `{ settled: false, unreachable: true }`，并把原因写到句柄的 `connection_lost`。运行时退出事件的记账仍先于这一步（R30-2 的顺序不变）。
- hub 面的 feed 没有 `loss()`，行为不变。
- 不变量：等待期间连接断开后 3 秒内 `waitEngine.wait` 返回；不存在带着已断订阅挂到预算耗尽的路径。

### R32-2 非顶号断线在同一次调用里续等（必须）

- `runDirectWait` 改为「连接 → 等待 → 按结果分类」的循环，总预算从调用开始算，重连不重置：
  - 终态、`input_required`、`aborted`、预算耗尽、`checkpoint`、`stalled`、带 `unknown_reason` 的终态性 `unknown`：原样返回。
  - `unreachable` 且原因不是 `terminal-replaced`（`socket-closed`、`heartbeat-timeout`、`rpc-degraded` 等）：退避后重连续等。
  - 原因是 `terminal-replaced`：不重连，按下一条返回结构化回执。
- 重连窗口默认 30 秒（`ZCODE_DIRECT_RECONNECT_MS`），退避 0.5、1、2、4 秒，之后 5 秒封顶。窗口内连不上，返回 `unknown` 加 `connection_lost`。
- 每次重连后重建 feed（workspace lease、会话 store 订阅、`onAgentRuntimeExited`），句柄状态沿用，语义与「同句柄再次调用 `zcode_wait`」一致（E9 实测 2.6–2.9 秒结算）。
- 被顶号时的回执：`ok: true`、`structured: true`、`status: "unknown"`、`error: "terminal-replaced"`、`connection_lost: { reason, at }`、`operation: { operation_id }`。`message` 写明任务不受影响、同句柄续等会重新占用终端。本机配对 hub（`hub.json` 同时有 `url` 与 `adminToken`，或 `ZCODE_HUB_URL` 加 `ZCODE_HUB_TOKEN`）时，`hint` 写明该设备由 hub 常驻服务、请改用 hub 传输。
- 回执新增 `reconnects`（本次调用的重连次数）。连接阶段重试用尽时也返回结构化回执，不走 `errorResult`。
- hub 代理句柄（`hub_operation_id`）路径不变。
- 不变量：单终端、等待途中发生一次非顶号断线 → 同一次调用 `completed`，`reconnects ≥ 1`，调用方只见一次返回；任务实际完成后 3 秒内结算。

### R32-3 零帧保活核对（必须，仅 direct）

- 订阅健康、投影说回合仍在跑（现在零读取的那个分支）时，距上一帧超过 `silentProbeMs`（默认 60000，环境变量 `ZCODE_WAIT_SILENT_PROBE_MS`）就走一次既有的读取与分类路径，确认连接和订阅确实还活着。读取成功且分类仍是运行中，回到等帧，计时重新开始；读取失败按 R32-1 处理。
- direct feed 提供 `silentFor()`：距上一帧的毫秒数，订阅建立时刻计一帧。hub 面的 feed 不提供，读取仍为 0。
- 不变量：direct 下健康连接、回合运行中 60 秒零帧，这 60 秒里 history 读取恰好 1 次；有帧时读取为 0。

### R32-4 连接阶段与发送流程的容忍（必须）

连接阶段指 `createRelay` 在执行业务之前抛出，此时没有任何请求发出，重试没有副作用。适用于 direct 下全部工具。

| 连接阶段的失败 | 处理 |
|---|---|
| `device-offline` | 每 0.5 秒重试，累计 5 秒；仍离线才回 `device-offline` |
| `socket-closed`、`heartbeat-timeout`、`rpc-degraded`、`connection-timeout`、`http-failed` | 退避重试，累计 10 秒 |
| `terminal-replaced` | 不重试，立即返回 |
| `auth-required`、`device-not-owned`、`invalid-*`、`bridge-closed`、`connection-cancelled` | 不重试 |

发送流程里、`send` 之前的断线：

- 原因是顶号：回 `terminal-replaced`，不重试。
- 原因是其它断线：重连，`submitSend` 从头重做（target → wake → history → attach → detail → ensureYolo → send），沿用同一个 `command_id`，最多 2 次、累计 15 秒；仍失败回 `upstream-reconnecting` 并带 `reason`。
- `submitSend` 的 `upstream-reconnecting` 回执增加 `command_id` 与 `reason`，重试时把 `command_id` 传回。
- `send` 之后保持 R29-4：`send-unconfirmed` 加 `command_id`，不自动重发，不自动对账。

只读工具（list、history、models、status）连接后遇到断线：重连重做 1 次；顶号不重试。

### R32-5 回执口径（必须）

| 情形 | 错误码 | 提示要点 |
|---|---|---|
| 被顶号 | `terminal-replaced` | 配对 hub：「该设备由 hub 常驻连接服务，direct 会被立即顶号，请用 hub 传输」。未配对：「另一个远控终端（官方远控网页、手机页或另一个客户端）连上了同一设备，中继每台设备同时只保留一个终端」 |
| 设备在中继上不在线 | `device-offline` | 「已自动重试 5 秒仍不在线。另一个终端刚断开时该状态会短暂出现；桌面端的远控开关没打开时才是真离线」 |
| 其它连接层失败，等待中 | `upstream-unreachable` | `connection_lost.reason` 带原始码 |
| 其它连接层失败，发送前 | `upstream-reconnecting` | 「连接在发出前断开（原因），消息未送达；稍后用同一内容重试」 |
| 其它连接层失败，其它工具 | `upstream-unreachable` | `reason` 带原始码 |

- `errorResult` 对未归一的码给通用提示，原始码放 `reason`，不再出现没有提示的裸码。
- `mcp/tools.mjs` 里 `zcode_wait`、`zcode_send_message` 的描述同步新字段（`connection_lost`、`reconnects`）与新口径。

### R32-6 测试补位（必须）

沿用 `createBridge({ connect })` 注入假连接（`test/bridge.test.mjs`、`test/device-direct.test.mjs` 已有 direct 用例）与 `createDirectWaitEngine({ overrides })` 的注入点。假 relay 要能触发断开通知、提供 `connected` 与丢失原因。

1. 回合运行中连接被顶 → 3 秒内返回 `unreachable`，句柄带 `connection_lost`。
2. 同一次 `zcode_wait`：第一次连接非顶号断线 → 重连 → `completed`；只见一次返回，`reconnects: 1`。
3. 被顶号 → 结构化 `unknown` + `terminal-replaced`，没有重连。
4. 重连窗口内一直连不上 → `unknown` + `connection_lost`。
5. 连接阶段 `device-offline` 两次后成功 → 调用成功（发送、等待、只读各一条）。
6. 发送流程 `send` 之前非顶号断线 → 重做后 `ok: true` 加 `operation_id`，桌面只收到一条输入。
7. `send` 之后断线 → 仍是 `send-unconfirmed` 加 `command_id`。
8. 零帧 60 秒 → 恰好 1 次保活读取；有帧 → 0 次。
9. 错误映射表驱动：协议层各失败码 → 期望的 bridge 错误码与提示，断言没有裸码。
10. hub 面回归：hub feed 没有 `loss()` / `silentFor()` 时，等待行为与 0.11.5 一致。

R29-1、R30、R31、`r28-direct-queue`、`device-direct` 与全量 `npm test` 保持通过。

### R32-7 文档与版本（应该）

- README 的 direct 一节补上：单终端约束下的行为、被顶号后的回执、非顶号断线的续等、`connection_lost` 与 `reconnects` 的含义。
- `docs/WAIT-BG-SETTLE-R31-20261212.md` 第十节已改为指向本文档；落地后再同步其中的时延数字。
- 版本号 0.11.6（`package.json`、`bin/zcode-remote.mjs`、`mcp/server.mjs`、`mcp/tools.mjs` 四处）。

### 交付

- 按 R32-1 至 R32-7 分条提交，提交信息写清根因；不 push、不部署。
- 自测只用受控假连接。hub 运行时不要对 Mac 真机发 direct 连接，那会顶掉 hub 的常驻连接。真机验收由验收方在停 hub 的窗口内做。
- 交付说明：逐项清单、目标测试与全量 `npm test` 的结果、提交哈希。

## 五、验收标准

Mac 真机，hub 停止，纯 direct，用 `tools/direct-repro/` 里的脚本；终结事件都在挂等开始 90 秒之后。

1. 单终端 send → 单次 wait（后台任务不短于 90 秒）→ `completed`，任务完成后 3 秒内。
2. 回合运行中被顶号 1 次 → 3 秒内 `status: unknown` 加 `terminal-replaced` 加 `connection_lost`，回执不再带「执行仍在进行」。
3. 等后台阶段被顶号 1 次 → 同上。
4. 2、3 之后同句柄续等 → `completed`。
5. 非顶号断线（等待途中本机断网约 5 秒后恢复）→ 同一次调用 `completed`，`reconnects ≥ 1`。
6. hub 运行时用 direct 发送 → 2 秒内 `terminal-replaced`，提示走 hub；hub 上游 5 秒内恢复。
7. 顶号周期约 11 秒，连续发送 10 次：每条文本在历史里至多一行；成功的一次带 `operation_id`；`send-unconfirmed` 的对账结论与历史一致；没有裸码。
8. 上一条连接断开 1 秒内新建连接，连续 5 次全部成功。
9. 回合运行中静默 130 秒 → 追踪里保活读取恰好 2 次；回合结束后 3 秒内 `completed`。
10. R32-6 十条、R29-1、R30、R31 与独立全量 `npm test` 通过。
11. hub 传输路径回归：hub 部署 0.11.6 后，原生 `zcode_send_message` → 单次 `zcode_wait` 一次真实任务 `completed`。

## 六、复现步骤

凭据目录（用完删除）：

```
mkdir -m 700 /tmp/zcode-direct-home
cp ~/.ydt/zcode-remote/auth.json ~/.ydt/zcode-remote/config.json /tmp/zcode-direct-home/
```

- hub 运行时：`ZCODE_REMOTE_HOME=/tmp/zcode-direct-home node tools/direct-repro/probe.mjs <会话ID> 20 10` → 1 秒内 `terminal-replaced`，hub 日志同期出现「上游连接被动断开（terminal-replaced）」。
- 单终端：`ssh tencent 'docker stop zcode-bridge-hub'`，重复上一步，连接保持；跑 `mcp-once.mjs` 的 send → wait；结束后 `docker start zcode-bridge-hub`。
- 等待途中被顶号：等待进行到第 20–25 秒时启动 `node tools/direct-repro/kicker.mjs 8 1500 300`。
- 发送途中被顶号：`node tools/direct-repro/kicker.mjs 70 3500 6500` 持续运行，同时用 `mcp-once.mjs` 连续发送。
- 设备在线抖动：`node tools/direct-repro/device-online.mjs 16 100`。

`mcp-once.mjs` 的步骤文件示例（`{{operation_id}}` 会替换成上一步返回的句柄）：

```
[
  { "tool": "zcode_send_message", "args": { "session_id": "<会话ID>", "text": "启动一个后台任务执行 `sleep 90`，本轮即可结束；后台任务结束后只回复一行 DONE。", "wait_seconds": 0 } },
  { "tool": "zcode_wait", "args": { "operation_id": "{{operation_id}}", "timeout_ms": 180000 }, "timeoutMs": 200000 }
]
```

## 七、验收记录

待开发交付后由验收方填写。
