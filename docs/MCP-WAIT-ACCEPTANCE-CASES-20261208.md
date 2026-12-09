# MCP 等待互通——验收案例流水（2026-12-08 → 2026-12-09）

本文是 `docs/MCP-WAIT-INTEROP-PLAN-20261208.md` 第 8 节的历史流水：三轮第一阶段复验（R1–R7）、第二阶段验收（W07/W08）、0.7.0/0.8.0 部署与真实链路实测、R12–R15 的发现-修复-验收全过程。**最终验收状态以计划文档第 8 节为准**，本文只作过程留档（复现证据、逐轮结论、部署参数）。

## 8. 第一阶段验收记录（2026-12-08，Codex 独立复核）

对象：提交 `13a67d9`、`0e519d3`、`c9f4868`（基于 `f7c7274`）。独立重跑 `npm test` 145/145 通过；另用临时脚本对引擎与受控 hub 栈做确定性复现。

### 8.1 通过项

| 清单项 | 证据 |
|---|---|
| W01 句柄与幂等 | send 返回 `op_` 句柄；同 session+inputId 重复注册同句柄；wait=0 可续等；受控栈实测重复等待不重投 |
| W02 独立等待 | `zcode_wait` / CLI `wait` / `POST /v1/operations/wait` 三面齐；`structuredContent` 与 content 同源；只读（不走 ensureYolo）；旧 hub 返回 `hub-upgrade-required` |
| W03 订阅并存 | 页面订阅 + Codex waiter 并存实测：页面 resync 仍成功，上游 unsubscribe 计数 0 |
| W04 边界 | inputId 边界切片止于下一条用户行；queue 排队中不结算（实测 working）；pending 优先于完成 |
| W05 恢复 | operations.json 原子落盘；hub 重启后 completed 句柄按原句柄返回缓存结果（实测） |
| W06 文档 | README 中/英、CLI help、工具描述均含标准路径与“不重发/不轮询”指引 |

### 8.2 必修缺陷（阻断进入第二阶段）

| # | 清单项 | 缺陷 | 复现证据 | 修复要求 |
|---|---|---|---|---|
| R1 | W04 | **取消/失败误报为 completed**。`inspect` 只返回 `{running, pending}`，丢弃了 `control.phase`。用户点停止后 phase=`completedInterrupted`、无 activeWorks、无 pending，引擎判为 completed 并返回半截文本作为最终结果。 | 脚本 A：phase=completedInterrupted → 返回 `completed` | `inspect` 增加 `phase`；引擎 classify 区分 `completedSuccess`→completed、`completedInterrupted`/`error`→cancelled/failed。`error` 时带 `lastError` |
| R2 | W04 | **旧句柄被后续任务阻塞**。`running` 是会话级标志。旧任务已完成、新任务在跑时，旧句柄永远拿不到结果（readState 返回 running=true），只能超时。 | 脚本 C：旧句柄+新任务运行中 → `working, wait_timed_out` | 分类前先看边界内是否已静默。已静默且 **inputId 边界后、下一条用户行之前** 的回合头已终结（或 phase 非 running 且本轮无 activeWork），即可结算；会话级 running 仅作参考，不能单独阻塞旧句柄 |
| R3 | W04 | **失联与运行中不分**。任务进行中桌面失联，readHistory 持续抛错/`ok:false`，引擎 `continue` 直到预算耗尽，返回 `working + wait_timed_out`，提示“执行仍在进行”。调用方按提示续等，永远等不到失联信号。 | 脚本 N：进行中关夹具 → `working`，message 引导续等 | 区分“读不到”与“还在跑”。连续 N 次读取失败（建议 3 次）且期间无任何成功读取 → 返回 `status: unknown` + `error: upstream-unreachable`，保留句柄可续等；不要用 working 掩盖失联 |
| R4 | W05 | **结果 TTL 在 wait 路径不生效**。`get()` 过期时返回 `result_expired:true`，但 `wait()` 直接读 `operations.get()` 裸条目，过期后仍返回旧 result；且 `render` 用 `entry.result_expired`（不存在）。 | 脚本 F：get 过期 true，wait 仍带 result | `wait()` 开头复用 `get()` 的 TTL 判断；render 以函数内计算结果为准 |
| R5 | W03 | **取消等待泄漏**。`wait(readers, id, {budgetMs})` 没有 abort/signal 入参。MCP 客户端断开、HTTP 请求 abort 后，引擎继续轮询到预算结束（实测 1.5s 预算内 74 次读）。清单要求“abort/timeout/异常路径均释放 waiter 资源”。 | 脚本 B：放弃后 74 次读 | 增加 `signal` 入参；hub 路由与 bridge 透传 `req.aborted`/`AbortSignal`；abort 时立即停止轮询并返回，不结算 |
| R6 | W03 | **多 waiter 无合并**。同句柄并发两个 wait，各自独立轮询（实测 history 读 4 次 = 2 waiter × 2 轮），没有 owner/reference 语义。hub 侧 `callRead` 只合并同 key 在途读，两次 wait 的轮询节奏不同步，合并不到。 | 脚本 G：双 waiter 4 次读 | 引擎内按 operation_id 合并 waiter：首个 waiter 驱动读取，其余挂起等待终态；或每个 waiter 注册 owner，读取由单飞行共享。取消一个 waiter 不影响其他 |
| R7 | W04 | **guide 模式边界不可靠**。guide 是对当前回合插话（steer），返回的 inputId 对应用户行会插在回合中间。`sliceFresh` 以该用户行为起点、下一条用户行为终点，取到的是“插话后的剩余回合文本”，不是 guide 请求的答复。 | 代码审读 `sliceFresh` + renderer steer 语义 | 本期要么在工具描述/README 明确 guide 句柄语义为“插话后至下一条输入前的回合尾部”，要么 guide 不返回 operation_id。二选一，不能默认承诺与 send 相同 |

### 8.3 非阻断建议

- `render()` 第 258 行 ``...(terminal && entry.state !== status && status !== 'working' ? {} : {})`` 是空操作，删除。
- `create()` 未返回 `operation_id`，但 README 写“每次 send / create 受理后都会返回”。补 register 或改 README。
- `hub-upgrade-required` 的 message 仍写 "<0.4.0"，与 `requiredHubVersion: 0.6.0` 不一致。
- 直接调用 `createSessionService()` 不注入 engine 时仍走旧 `waitForReply`，与“删除两处文字稳定判据”不符；建议 engine 必注入或去掉回退分支。

### 8.4 结论

第一阶段 **未通过**。R1–R7 修复后重新验收，通过后再进入第二阶段（W07/W08）。


### 8.5 复验记录（第二轮，提交 `53f488e` / `53fa27c`）

独立重跑 `npm test` 152/152 通过。R1–R7 定向复现结果：

| # | 复现结果 | 判定 |
|---|---|---|
| R1 | phase=completedInterrupted → `cancelled`；phase=error → `failed` + `last_error` | 通过 |
| R2 | 旧句柄 + 新任务 running → `completed`，返回旧结果 | 通过 |
| R3 | 连续读失败 → `unknown` + `error: upstream-unreachable` | 通过 |
| R4 | 结果 TTL 过期 → `result: null` + `result_expired: true` | 通过 |
| R5 | abort → `aborted: true`，驱动者停止轮询 | 通过 |
| R6 | 双 waiter 合并，history 读 2 次（单驱动） | 通过 |
| R7 | guide 语义在工具描述/schema/README 中英均写明 | 通过 |

### 8.6 第二轮残留缺陷（阻断进入第二阶段）

| # | 清单项 | 缺陷 | 复现证据 | 修复要求 |
|---|---|---|---|---|
| R8 | W03 | **非驱动 waiter 的 abort 不即时生效**。R6 合并逻辑中，`drive` 只接收首个 waiter 的 `signal`；后续挂起 waiter 被 abort 时，要等驱动者的预算耗尽才能返回。清单要求“取消等待只释放自身订阅”。 | 脚本 R6b：挂起 waiter B abort 后 1869ms 才返回（预算 2000ms） | 每个 waiter 的 `signal` 独立监听：挂起 waiter 被 abort 时立刻返回 `aborted: true`，不影响驱动者与其他 waiter；驱动者被 abort 时按现有逻辑交接 |
| R9 | W04 | **turnClosed 跳过 phase 检查，丢失取消信号**。`classify` 在 `turnClosed=true` 时跳过 phase 映射。若旧任务被用户停止后又在同会话发新任务，旧句柄会被判 `completed` 而非 `cancelled`。 | 脚本 R2b：旧任务 stopped + 新任务 → `completed` | 边界切片内的回合头（turnHeader 行）带有 `state`（completedSuccess/completedInterrupted/error）。从历史行里取本回合的终结状态，不依赖会话级 `phase`；会话级 phase 仅在无回合头信息时作兜底。若摘要行不含回合头，扩展 `summarizeMessage` 保留该字段 |

### 8.7 第二轮结论

R1–R7 修复有效。R8、R9 修复后重新验收，通过后进入第二阶段（W07/W08）。


### 8.8 第三轮复验记录（提交 `af6d14a`）

独立重跑 `npm test` 156/156 通过。定向复现：

| # | 场景 | 结果 | 判定 |
|---|---|---|---|
| R8 | 挂起 waiter B abort → 立即返回 `aborted: true`（0ms），驱动者 A 不受影响、按自身预算结算 | 通过 |
| R9 | 旧任务 stopped（回合头 completedInterrupted）+ 新任务 running → `cancelled` | 通过 |
| R9b | 回合头 completedSuccess → `completed` | 通过 |
| R9c | 回合头 running、未收口 → `working` + 超时（阶段性文本不结算） | 通过 |
| everSucceeded | 残留未声明变量已删除；R3 失联判定恢复正常 | 通过 |

### 8.9 第一阶段结论

**第一阶段（W01–W06）验收通过。** 提交范围 `13a67d9`…`af6d14a`。可进入第二阶段（W07/W08）。


### 8.10 第二阶段验收记录（提交 `df1ba4c` / `a607a2f`，0.7.0）

独立重跑 `npm test` 164/164 通过。协议适配器定向复现 7 组：

| # | 场景 | 结果 | 判定 |
|---|---|---|---|
| T1 | 协商门：modern+声明→true；modern 未声明→false；旧日期+声明→false | 通过 |
| T2 | 逐请求门：send+_meta→task；send 无 _meta→内联；wait 工具→内联；未协商→内联 | 通过 |
| T3 | create→`resultType:task`+pollIntervalMs 2000+ttlMs 24h；get(working)→`complete`+working；get(completed)→内联 result+structuredContent；cancel→跟踪取消；再 get→cancelled | 通过 |
| T4 | 未知 taskId → -32001 | 通过 |
| T5 | failed → error.message=last_error，无 result 字段 | 通过 |
| T6 | input_required → inputRequests | 通过 |
| T7 | 带 progressToken 的任务终态恰好发 1 条 notifications/progress（token 回带） | 通过 |

审读中排除的疑点：`working` 时 `resultType: 'complete'` 符合 SEP-2663（参考 fastmcp models.py:113 “tasks/get 本身即 complete”）；`tasks/cancel` 只取消跟踪不停止执行，与 README 声明及 zcode_wait 取消语义一致。

e2e 全链路（真实 stdio MCP 子进程 → 真实 hub）：2026-07-28 握手宣告扩展 → tasked send → CreateTaskResult → tasks/get 至 completed → 内联 reply → 终态 progress 通知恰好 1 条。

### 8.11 第二阶段结论

**第二阶段（W07/W08）验收通过。** 范围限制如实声明：可任务工具仅 `zcode_send_message`；`tasks/update` 不支持；W08 仅验证服务端通知可达，未对任何第三方 harness 实测自动唤醒。

### 8.12 待用户决定

- **部署**：生产 hub 仍为 0.5.0。0.6.0 + 0.7.0 共 8 个功能提交（`13a67d9`…`a607a2f`）未发布。部署/共享 hub 重启沿用原会话授权。
- **真实 harness 矩阵**：Codex Desktop（zcode_bridge MCP）路径有配置、未实测；FastMCP 等第三方客户端未安装。若要声明跨 harness 兼容，需补实测。


### 8.13 部署记录（2026-12-08）

| 项 | 结果 |
|---|---|
| 部署方式 | 按 `docs/LOCAL-OPERATIONS.md` 标准流程：rsync 源码 → `deploy/deploy.sh` |
| 部署前 | hub 0.5.0 healthy；镜像打 tag `zcode-bridge-hub:rollback-20261208-v050`；源码 `ops/wait-070-20261208/source-before-v050.tgz`；Nginx 配置备份同目录 |
| 部署后 | hub **0.7.0** healthy；`capabilities.wait: true`；公网 `/healthz` 200 |
| 完整性 | `.env` / 三份 token 的 sha256 与部署前一致；Nginx 站点配置与备份逐字节相同 |
| 磁盘 | 96%（余 1.8G，部署前 1.9G） |
| 回滚 | `docker tag zcode-bridge-hub:rollback-20261208-v050 zcode-bridge-hub:local && cd /opt/zcode-bridge && docker compose -f hub/compose.yml up -d` |

### 8.14 Codex 真实链路实测（2026-12-08）

路径：Codex 本机 stdio MCP 子进程（`mcp/server.mjs` 0.7.0）→ 生产 hub 0.7.0 → 真实桌面 ZCode（会话 `sess_c93f6c07`，协议 2025-06-18）。两次实测均取得正确结果。

| 步骤 | 实测 #1 | 实测 #2 |
|---|---|---|
| initialize / tools/list | server 0.7.0；12 工具，含 `zcode_wait` | 同 |
| send(wait=0) | 5.8s 受理，`op_9232f7c5…` | 5.1s 受理，`op_bb937470…` |
| zcode_wait | 17.8s → `completed`，result `链路验证通过` | 3s 预算 → `working`+timed_out（4.8s）；再等 → 5.6s `completed`，result `第二次验证通过` |
| 重复 wait | 0ms 返回缓存，文本相同 | — |
| 投递次数 | 历史中 QA 用户行恰好 1 条 | — |

实测暴露两项缺陷（阻断“生产可用”结论）：

| # | 缺陷 | 证据 | 修复要求 |
|---|---|---|---|
| R10 | **hub 路径 send 返回值缺 `inputId`**。`service.send()` 已返回 `inputId`，但 hub `handleSend` 重新组装响应体时只取 `session/mode/ack/reply/operation_id`。direct 面有、hub 面没有，两面不一致；调用方拿不到 `input_id` 无法自行对账。 | 实测 #2 keys=`[ok,session,mode,ack,reply,operation_id]`，`inputId` 仅藏在 `ack.result.inputId` | `hub/server.mjs` handleSend 响应体补 `inputId: submitted.inputId`；`zcode_wait` 的 `operation` 对象已带 `input_id`，send 面对齐 |
| R11 | **等待预算被状态读取撑爆**。`wait(timeout_ms: 3000)` 实际 `elapsed_ms: 4842`（超 61%）。引擎 `remaining` 只在 sleep 前检查，随后 `readState` 走 `inspectOnly`（attach→detail→detach 三次 RPC）可能 1–2s，classify 完成即超预算。清单 W03 要求 deadline 覆盖状态读取全程。 | 实测 #2 wait#0：budget 3000 → elapsed 4842 | `readState` 接受剩余预算（传 signal 或 ttl），超预算即放弃本轮分类、按 working+timed_out 返回；`inspectOnly` 的 detach 走 finally 不计预算 |


### 8.15 R12 + P1–P7 验收记录（提交 `bd9e4c5`…`7df97a8`，0.8.0）

独立重跑 `npm test` 191/191。定向复现：

| # | 场景 | 结果 | 判定 |
|---|---|---|---|
| R12-S6 | 回合头 running + readState 挂起 | `working` + 超时，不结算 | 通过 |
| R12-S7 | 回合头 completedInterrupted + readState 挂起 | `cancelled` | 通过 |
| R12-S8 | 回合头 completedSuccess + readState 挂起 | `completed` | 通过 |
| R12-S9 | 无回合头 + readState 挂起 + 静默 | `completed` + `verdict_source: quiescence-fallback` | 通过 |
| R12-timer | 纯 Promise readState、无 keepAlive | 正常返回（ref'd 计时器） | 通过 |
| P1 | `waitMaxBudgetMs()` 默认 10800000；三处同源 | 通过 |
| P2 | deploy.sh `location /` 11000s、ws2 3600s | 通过 |
| P3 | 无 waiter，sweeper 在任务完成后 100ms 内推进到 completed 并落盘 | 通过 |
| P3b | waiter 驱动中 `workingOperationIds()` 排除 inflight | 通过 |
| P4-codex | TOML 文本级编辑：保留顶层注释/model/其他 server/行尾注释/custom_key；只更新 command/args/tool_timeout_sec；幂等不产生新备份；结果通过 tomllib 校验 | 通过 |
| P4-claude | JSON：`timeout: 10800000`，其他 server 与顶层键保留；坏 JSON 拒写 `invalid-config` | 通过 |
| P5/P6/P7 | README For AI agents、pair hint、工具描述 | 代码审读通过 |

### 8.16 部署记录（0.8.0）

`rsync` + `deploy/deploy.sh`，EXIT=0。hub **0.8.0** healthy，公网 200，密钥 SHA 一致，Nginx `location /` `proxy_read_timeout 11000s`。回滚镜像 `zcode-bridge-hub:rollback-20261208-v070`，备份目录 `/opt/zcode-bridge/ops/wait-080-20261208/`。

### 8.17 Codex stdio 真实链路实测（0.8.0）

路径：本机 stdio MCP（`mcp/server.mjs` 0.8.0）→ 生产 hub 0.8.0 → 真实桌面 ZCode（`sess_c93f6c07`，协议 2025-06-18）。

| 步骤 | 结果 |
|---|---|
| initialize / tools/list | server 0.8.0；12 工具；`timeout_ms` 描述含"最大默认 10800000" |
| send(wait=0) | 7.0s 受理，`op_83e49263…`，`inputId` 返回且与 ack 一致（R10 生效） |
| zcode_wait(timeout_ms=10800000) | **被接受**；26.5s → `completed`，result `0.8.0 链路验证通过`；`verdict_source: quiescence-fallback` |
| sweeper 验证 | send2 后不调 wait，25s 后 zcode_wait：仍耗 **9.0s** 才返回 `completed`（预期秒回缓存） |
| 投递次数 | 历史中 QA 用户行恰好 2 条 |

单次 `zcode_wait` 挂满全程的链路成立：40 分钟任务 = 1 次调用。

### 8.18 实测暴露：R13 真实桌面时延下 classifyCap 与 sweeper chunk 不成立

对真实桌面定向计时（3 轮）：`readHistory` 2835 / 3768 / 3079 ms；`readState`（attach→detail→detach）约 **3902 / 2947 / 2560 ms**。

| 现象 | 根因 |
|---|---|
| 第一条 wait 的 `verdict_source` 是 `quiescence-fallback` | `classifyCapMs: 1500` < 真实 readState 耗时，**生产上每次 classify 都超时**，回合头映射与 R1/R9 权威判据实际未生效，全部走弱判据兜底 |
| sweeper 25s 没推到终态 | sweeper `chunkMs: 2500`，单次 `readHistory` 就 3s，一个 chunk 吃不下一轮完整读取；5s 间隔 × 2.5s chunk，有效推进时间 <50% |

修复要求（R13）：
1. `classifyCapMs` 从固定 1500 改为按实测自适应：首次分类用较小 cap（如 2000）探测，超时则下一轮翻倍（上限 = min(剩余预算, 15000)）；或直接改为 `min(剩余预算, 10000)`——目标是在真实桌面 2.5–4s 的 readState 下**能拿到权威判据**。
2. sweeper `chunkMs` 默认从 2500 提到 ≥ 8000（覆盖一次 readHistory + 一次 readState），间隔保持 5s；或改为"上一轮结束即开始下一轮"的连续推进（无固定 interval），直到该条目终态。
3. 真实链路验收标准加一条：`zcode_wait` 完成时 `verdict_source` **不得**是 `quiescence-fallback`（正常路径必须走回合头/权威判据）；sweeper 推进后 wait 应 ≤500ms 返回缓存。


### 8.19 R14 验收记录（提交 `8ca180a` / `eb378a9`，2026-12-09）

独立重跑 `npm test` 195/195。ZCode 找到的根因：R11 引入的 `inspectOnly bounded` 里 `setTimeout` 的 delay 被写成 `reject()` 的第二参——`setTimeout` 缺 delay **恒立即触发**，`readState` 每次 ~1ms 就抛 `wait-budget-exhausted`。权威判据自 R11 起在生产上从未生效；单测全绿是因为引擎单测直接注入 `readState`，绕过了 session-service 这层。同时 R14 把静默兜底门控改为 cap 翻到顶（15000）后再超时 2 次。

部署后真实链路（Codex stdio → hub 0.8.0 → 真实桌面）：

| 测试 | 结果 |
|---|---|
| T1 单次 `zcode_wait(timeout=3h)` 阻塞等真实任务（读 3 文件 + 汇总） | **31.1s 阻塞到完成**，`completed`，`verdict_source: null`（权威判据），结果正确；`cap: 4000` 一次命中 |
| T2 sweeper 推进后 wait 秒回 | 清理僵尸后：**40s 推进到 completed，wait 71ms 秒回**，`verdict_source: null` |

「一次调用阻塞到任务完成再退出」已成立。

### 8.20 实测暴露：R15 僵尸 working 条目拖死 sweeper

生产 `operations.json` 里有 4 个 3–5 小时前的 `working` 条目（对应任务的 inputId 早已滚出 60 条历史窗口）。`sliceFresh` 找不到 inputId 行 → `inputFound=false` → `fresh=[]` → `stamp=null` → 永不触发 classify → 每个 30s chunk 耗尽后 `persist()` 写回 `working`。

sweeper 按 Map 插入顺序串行处理，每轮 4×30s=120s+ 全耗在僵尸上，新 op 排在后面永远轮不到。实测：有僵尸时新 op **180s 未推进**；清掉僵尸（停 hub → 改盘 → 起 hub）后新 op **40s 推进完成**。

这是生产故障模式：任何会话累积超过 60 条消息后，旧 op 全部变僵尸，sweeper 逐渐失效。

修复要求（R15）：
1. **边界滚出判定**：`inputFound=false` 且 `after_message_id` 也不在当前窗口内（历史窗口里找不到边界消息）→ 原执行已无法追踪，标 `unknown` + `unknown_reason: 'boundary-scrolled-out'`，从 working 列表移除。附 message 引导用 `zcode_read_session` 人工核对。
2. **无进展降级**：sweeper 对同一 op 连续 N 个 chunk（建议 3）没有任何状态推进（`_classifyTimeouts`、`stableCount`、`_classifyCapMs` 都未变化）→ 标 unknown，不无限重试。计数挂 entry 上。
3. **sweeper 调度**：按 `created_at` 倒序处理（新 op 优先），或每轮对单条目只给一个 chunk 后轮转，避免一条卡死拖住全部。
4. **load() 恢复**：磁盘上 `state: unknown` 的条目加载后不得回到 working。
5. 测试：构造 inputId 不在 60 条窗口内的 op → 断言一个 chunk 内变 unknown；构造 1 个僵尸 + 1 个新 op → 断言新 op 在 2 个 chunk 内推进到终态。

R14 本身通过；R15 修复后复验 sweeper 的「推进后秒回」在不清理僵尸的情况下也成立。


### 8.21 R15 验收记录（提交 `bda6162` / `dbca475`，2026-12-09）

独立重跑 `npm test` 200/200。部署后生产验证（Codex stdio → hub → 真实桌面）：

| 测试 | 结果 |
|---|---|
| 注入 2 个僵尸 working（inputId 不存在） | hub 启动后首个周期内标 `unknown / boundary-scrolled-out`，`_boundaryMisses: 4` |
| 有僵尸时发真任务（queue 模式，排在 ZCode 正在处理的任务后） | **40s 推进到 completed** |
| 推进后 `zcode_wait` | **70ms 秒回缓存**，`verdict_source: null` |

### 8.22 阻塞等待端到端记录（2026-12-09）

单次 `zcode_wait(timeout_ms=10800000)` 阻塞等 ZCode 完成 R15 修复：**249s** 返回 `completed`，result 内含完整交付文本（提交号、测试结果、逐项自验），`verdict_source: null`。过程中无轮询、无读历史。

R14 + R15 通过。「一次调用阻塞到任务完成再退出」与「sweeper 后台推进、重连秒回」在生产上均成立。

## 8.7 R17：sweeper no-progress 误判活任务（2026-12-09，0.8.2）

**现象（生产）**：用户发起 0.8.2 任务后用 `zcode_wait` 挂等，会话持续正常干活（工具连续执行、status=running），约 10 分钟后等待引擎返回 `unknown / unknown_reason: no-progress`——任务活着，引擎却放弃了跟踪。

**根因（两个）**：
1. `progressFingerprint` 只含 `state|_classifyTimeouts|_classifyCapMs|_stableCount|verdict_source`。流式任务输出持续变化会把 `_stableCount` 反复重置，指纹跨 chunk 恒定 → 被判 no-progress。「本次输入之后有没有真实进展」的信号（fresh 消息数/末条 id/末条状态）完全没进指纹。
2. 注释声称 inflight 排除，但 R16 分片续等的片间空窗（两个 240s HTTP 片之间 hub 侧 inflight 短暂为空）让「正在被 waiter 驱动」的条目也进了 sweeper 的 no-progress 计数。

**修复**：
- 引擎 `writeBack` 暴露 fresh 进展信号：`entry._freshCount/_freshLastId/_freshLastStatus/_freshSig`，内容变化即刷新 `entry._lastProgressAt`（真实进展锚点）。
- 指纹改为 `state|_classifyTimeouts|_classifyCapMs|verdict_source|_freshCount|_freshLastId|_freshLastStatus`——**不含 `_stableCount`**（静默重复计数的变化不算进展）。
- 判定加双条件：连续 3 chunk 指纹不变 **且** 距 `_lastProgressAt` ≥ `ZCODE_WAIT_NO_PROGRESS_MS`（默认 600000）。
- 引擎新增 `inflightOperationIds()`；sweeper 每条目处理前跳过 inflight（竞态防御），保持「驱动前/后」指纹比较。
- 上限保护：句柄自 `created_at` 起追踪超过 `waitMaxBudgetMs()`（3h）→ `unknown/stale`，绝不冒充 completed。

**证据**：`test/wait-no-progress.test.mjs` 4 条——a) fresh 每轮变化 + 阈值 100ms × 30 chunk 仍 working；b) 真静默 + 权威 running，`_stableCount` 确实变化但指纹不算进展，超阈值转 no-progress；c) 客户端挂等 1.2s（阈值 100ms）不被计数；d) created_at 拨回 4h → stale。修复前同形的 R15 用例（静态内容 + running）会把活任务误判；修复后 R15 用例需显式传小 `noProgressMinMs` 才触发（语义 = 真静默才降级）。

## 8.8 0.8.2 交付（2026-12-09）

版本 0.8.2（package.json / package-lock.json / bin VERSION / hub VERSION / mcp serverInfo 五处一致）。提交：`423b9d3`（R17）→ `51c2746`（U1–U3）→ `5a84798`（U4–U6）→ 本节（U7）。

| 项 | 内容 | 证据 |
|---|---|---|
| R17 | sweeper no-progress 误判活任务：指纹加入 fresh 内容信号（去 `_stableCount`）、`_lastProgressAt` 锚点 + `ZCODE_WAIT_NO_PROGRESS_MS`（默认 10 分钟）、inflight 竞态跳过、3h 追踪上限转 stale | `test/wait-no-progress.test.mjs` 4/4——a) fresh 每轮变化 × 30 chunk 阈值 100ms 仍 working；b) 真静默超阈值转 `no-progress`（`_stableCount` 确实变化但不算进展）；c) 客户端挂等 1.2s 不被计数；d) created_at 拨回 4h → `stale` |
| U1 | 桌面端升级/重启后常驻主动重连：`keepReconnecting` 不再以页面在线为前提（`ZCODE_HUB_ALWAYS_RECONNECT=0` 可关）；退避=首败立即重试一次 → 10s 指数到 120s 加抖动；不可重试（auth-required/device-not-owned）即停、请求到来 resume | `test/upstream-loss.test.mjs` 7/7——重写第三条：无页面断开后只发状态查询，10s 内自主重连（`lastLostAt` 断言感知，kick→重连窗口 <100ms 轮询采样不到属正常） |
| U2 | upstream 状态可解释：`lastError/lastLostReason/lastLostAt/reconnectAttempts/nextRetryAt` 进入 `snapshot()`/`info`，透出 `/v1/status` upstream、`/v1/admin/status` upstream + `targets[].upstream` 同款字段；`state.error` 语义=当前未连接，不表示不可恢复 | 同上套件：断开入档断言（lastLostReason/lastLostAt）、连上后 lastError 清空、U3-d 退避计划可见（`nextRetryAt` 为未来 epoch） |
| U3 | upstream-loss 改造：第三条改写为后台自主重连；新增 a) 状态查询只读（`ZCODE_HUB_ALWAYS_RECONNECT=0` 时 deviceLookups 不增）b) 断开 2s 后首个业务调用 ≤3s 200 c) device-not-owned 停止重连+resume 再报同错 d) 连续失败 attempts 递增+nextRetryAt 存在；DEF-021 前两条不破坏 | 同上套件 7/7；夹具新增 `deviceHidden`/`deviceLookups` 旋钮，hub 新增 `ZCODE_HUB_CONNECT_TIMEOUT_MS`/`ZCODE_HUB_RECONNECT_BUDGET_MS`（测试观测窗口用） |
| U4 | `zcode-bridge upgrade [--check] [--yes] [--ssh] [--remote-dir] [--timeout]`：目标校验（loadHub→healthz→admin/status，任一不满足 `upgrade-incorrect-hub` 不部署）→ rsync（清单与 LOCAL-OPERATIONS 一致）→ 服务器 deploy.sh → 轮询健康检查；一致=already-up-to-date；本地比 hub 旧=拒绝降级 | `test/upgrade.test.mjs` 6/6——目标校验三连失败用例、命令形状断言（rsync 清单/ssh 串/排除 hub/codex-token）、防降级、already-up-to-date 零命令执行 |
| U5 | `lib/compat.mjs`：`SUPPORTED_DESKTOP = { '4.1','4.2' }`；compatibility=supported/unverified/unsupported/unknown；`zcode_status` / `zcode_list_devices` 回执带 `compatibility`；`updateStatus` 输出 local-newer/local-older/local-different/hub-unreachable | `test/upgrade.test.mjs` compat 断言；bridge 回执字段（direct/hub 两条路径） |
| U6 | MCP 工具 `zcode_hub_update(action: check\|deploy)`：check 只读随时可调；deploy 需 `ZCODE_ALLOW_HUB_DEPLOY=1`（未设置 `hub-deploy-not-allowed`）；工具描述写明；SERVER_INSTRUCTIONS 加一句；接入 TOOL_NAMES/ALLOWED + bridge.call 本地拦截（不经远控链路） | `test/mcp.test.mjs` 清单 13 工具、`test/cli.test.mjs` tools/list=13、`test/upgrade.test.mjs` U6 用例（deploy 默认拒绝/check 返回状态） |
| U7 | README 中英「升级 hub」小节（CLI+MCP 入口、同步清单、兼容升级不动 hub）、README/LOCAL-OPERATIONS「跟版本绑定」改写为兼容性表+自动检测+处理流程、环境文档追加 0.8.2 一行 | 本提交（docs） |

**全量回归**：`npm test` = **218/218**（204 基线 + R17 4 条 + upstream-loss 改造后 +4、upgrade 6 条、清单断言更新）。工具清单相关断言同步更新（mcp 13、cli tools/list 13、mcp-e2e 清单含 zcode_hub_update）。

**未完成/待办**：无清单内遗留。`zcode_hub_update(action: deploy)` 的真实部署路径（rsync+deploy.sh 打真实服务器）未在本轮实测——单测全注入覆盖了流程与失败分支；生产首次使用时以 `--check` 先行核对。`docs/EXECUTOR-ABSORPTION-PLAN.md` 的未提交改动保持原样（未夹带）。
