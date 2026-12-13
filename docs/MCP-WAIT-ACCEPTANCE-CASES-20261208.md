# MCP 等待互通——验收案例流水（2026-12-08 → 2026-12-10）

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

**未完成/待办**：无清单内遗留。`zcode_hub_update(action: deploy)` 的真实部署路径（rsync+deploy.sh 打真实服务器）未在本轮实测——单测全注入覆盖了流程与失败分支；生产首次使用时以 `--check` 先行核对。
## 8.9 0.8.2 验收记录（Codex 独立复核，2026-12-09）

独立重跑 `npm test` = **218/218**（exit 0，82s）；逐项代码审读 + 生产验证。提交 `423b9d3` / `51c2746` / `5a84798` / `374e9dc`。

| 项 | 判定 | 证据 |
|---|---|---|
| R17 | 通过 | diff 审读：指纹去 `_stableCount`、加 fresh 条数/末条 id/末条状态；双条件（连续 3 chunk 不变 **且** 距 `_lastProgressAt` ≥10 分钟）；inflight 跳过；3h 转 `stale`。`test/wait-no-progress.test.mjs` 4/4 |
| U1 | 通过 | 生产：容器网络层切断 hub→中继的全部连接（`ss -K`），期间无任何业务请求。日志：05:51:33.326 `上游连接被动断开（socket-closed），第 1 代结束` → 同毫秒 `连接上游（第 2 代）` → 05:51:34.46 `已连接：desktop=4.2.0`（≈1.1s）。当时仅 1 个页面会话在线，单会话只绑一台设备；**两台设备的上游都在 1.1s 内恢复**，无页面绑定的那台即走默认的常驻重连 |
| U2 | 通过 | `/v1/status` upstream 与 `/v1/admin/status` 的 upstream、`targets[].upstream` 均带 `lastError/lastLostReason/lastLostAt/reconnectAttempts/nextRetryAt`；恢复后 `lastError=null`、`reconnectAttempts=0`、`nextRetryAt=null`，`lastLostReason=socket-closed`、`lastLostAt` 保留 |
| U3 | 通过 | `test/upstream-loss.test.mjs` 7/7；状态查询只读（不隐式建连） |
| U4 | **不通过，返修** | ① `zcode-bridge upgrade --check` 报「未知选项：--check」——`parseArgs` 布尔集合只登记了 `--yes`；② rsync 源是相对路径 `lib vendor …`，依赖进程 cwd，MCP 进程的 cwd 是 Codex 工作区而非仓库根；③ `--yes` 与 MCP deploy 会放行降级；④ 版本相等时 `updateAvailableReason` 叫 `local-different`；⑤ 没有 `--force`（版本相同但代码不同时无法部署）；⑥ 部署后不执行服务器的 `release-cleanup.sh` |
| U5 | 部分不通过 | `zcode_status` 的 `compatibility=supported`（4.2.0）正确；`zcode_list_devices` 恒为 `unknown`——读的是 `row.version`，实际字段在 `row.meta.version` |
| U6 | 部分不通过 | check 路径可用（直接调库函数，绕过了 CLI 参数解析）；deploy 路径受 U4-②③ 影响。新工具需重启 Codex 后才出现在会话工具清单里 |
| U7 | 通过 | README 中英「升级 hub」、LOCAL-OPERATIONS 版本兼容性改写、环境文档 |
| 新发现 | 返修 | **hub 启动后不主动建连**：部署后 `/v1/status` 为 `connected:false, error:null`，直到首个业务请求（`list_sessions`）才建连。常驻语义应覆盖 hub 自身重启 |

**部署记录**：源码 `374e9dc`（0.8.2），走 LOCAL-OPERATIONS 的手工命令（rsync 排除凭据与 data → `deploy/deploy.sh`，EXIT=0 → `release-cleanup.sh`）。回滚镜像 `zcode-bridge-hub:rollback-20261209-v081`（=0.8.1）。升级工具因 U4 缺陷本次未用于部署。公网 `/healthz` 200、`/v1/status` version 0.8.2、上游 connected（desktop 4.2.0）、磁盘 1.8G free。

## 8.10 实测暴露：回合结束 ≠ 任务结束；历史窗口有上限（2026-12-09，ZCode 4.2.0）

**现象**：0.8.2 任务横跨多个回合，`zcode_wait` 在第一个回合尾部就返回了 `completed`。

| 时间（CST） | 事件 |
|---|---|
| 10:01:57 | 回合 A 结束：「全量后台运行中。等待结果后写交付节并提交。」后台测试仍在跑 |
| 10:03:09 | 测试结束（exit=1），ZCode 被自动唤醒开回合 B，重跑全量 |
| 10:03:52 | 回合 B 结束：「等全量结果」，后台又在跑 |
| 10:05:10 | 重跑结束（exit=0），再次被唤醒开回合 C，写交付节、提交 |
| 10:06:11 | 回合 C 结束：「全部完成」 |

等待引擎只认「本次输入之后的回合尾部」，于是在 10:01:57 报完成。调用方据「回合结束」推断任务被搁置，属于误判——任务全程在正常推进。

**地面真相**（生产直连读原始 detail 快照与历史，两个探针）：

探针 1——后台 `sleep 150`，启动后立即结束回合：

```
回合结束后 4s 的快照：
  control:         { phase: "completedSuccess", sessionEnded: true, canStop: false, activeWorks: [] }
  backgroundWorks: [{ workId: "exec_8808…", kind: "bash", title: "Run 150-second background probe task",
                      status: "running", startedAt: 1796794864471, cancellable: true, anchorRowId: null }]
  subagents:       { revision: 1, childSessionIds: [...3], running: [], endedTotal: 3 }
  queue:           { items: [], autoDrain: true }；pendingCommands: []
后台结束后（唤醒回合已跑完）的快照：
  backgroundWorks: [{ ..., status: "resultPending", endedAt: 1796795014309, cancellable: false }]
  唤醒回合首条助手行 created = 1796795014388（距 endedAt 79ms），completed = 1796795018661
```

- 现有引擎只读 `control.activeWorks / phase`，把同级的 `backgroundWorks` 丢掉了——而它正是「后台还有活」的权威信号。
- 启动后台任务的那条工具行在历史里就是普通的 `tool:Bash:completed`，没有任何后台标记：**只读历史分不出来**。
- 唤醒回合在历史里**没有输入行**（上一条助手行之后直接是新的助手行）：不能靠输入类型识别续接回合。
- `resultPending` 在结果被唤醒回合处理完之后**仍留在快照里**：不能把 `running|resultPending` 一律当「活着」，否则永远等不到头。

探针 2——后台 `sleep 25` + 前台 `sleep 45`（后台在回合进行中完成）：回合**不被打断**，前台跑满、正常收尾，之后也没有补唤醒回合（收尾后 42s 内会话保持 idle）。所以 `completedInterrupted` 路径不需要为后台通知做特殊处理。

协议定义（vendored 官方协议与 4.2.0 `app.asar` 一致）：

```
backgroundWorks: [{ workId, kind: "bash"|"subagent"|"workflow", title,
                    status: "running"|"resultPending"|"failed"|"cancelled",
                    startedAt, endedAt?, cancellable, anchorRowId? }]
subagents?: { revision, childSessionIds, running: [...], endedTotal }
goal?: { status: "active"|"paused"|"verifying"|"verified"|"notSatisfied"|"failed", activeRunStartedAtMs, ... } | null
queue: { items, autoDrain }；pendingCommands: []
```

**相邻缺口：历史窗口上限**。`zcode_read_session(limit=200)` 实际只返回 **77 条**——桌面 history RPC 有窗口上限（实测 75–80 条浮动）。等待引擎每轮取最近 60 条，并要求「本次输入行」或「发送前基准行」仍在窗口内，连续 4 轮找不到即判 `unknown/boundary-scrolled-out`（`inputFound` 一旦为真会保留，但 `boundaryPresent` 看的是本轮窗口）。实测：0.8.2 任务的输入行已滚出窗口，中途追加的 R17 要求位于窗口第 4 行、其后 60+ 行。R17 修好后，同规模的长任务会改死于 `boundary-scrolled-out`。

## 8.11 R18 需求：等待绑定到任务（在途工作感知 + 输入行滚出续追），目标版本 0.8.3

**原则**：`completed` 的含义是「本次输入触发的回合已结束，**且**会话里没有本次任务留下的在途工作（后台 shell / 子智能体 / 进行中的 Goal）」。有在途工作就不结算，跨着自动唤醒的续接回合继续等，直到某次回合结束时没有在途工作。

### R18-1 状态读取带在途工作（`lib/session-service.mjs` 的 `inspect`）

`inspect()` 返回值新增（都来自同一个 detail 快照，不增加 RPC）：

```
background:      [{ workId, kind, title, status, startedAt, endedAt }]   // snapshot.backgroundWorks ?? []
subagentsRunning: number     // (snapshot.subagents?.running ?? []).length
goalActive:      boolean     // snapshot.goal?.status 为 'active' 或 'verifying'
```

`workflowRuns` 的形状本期未取证，不纳入判定。受控夹具的 detail 快照补齐这些字段，形状照 8.10 的地面真相。

### R18-2 完成判据（`lib/execution-wait.mjs` 的 `classify`）

在现有逻辑要 `settle('completed')` 的位置之前先判定在途工作：

```
属于本操作的后台工作 = backgroundWorks 中 startedAt >= entry.input_created 的条目
                        （input_created 未知时全部计入）
未消费（resultPending） = endedAt 已设，且读取窗口内没有任何助手行 r 满足
                          (r.created <= endedAt <= r.completed) 或 (r.created >= endedAt)
在途 = 属于本操作 且 (status === 'running' 或 (status === 'resultPending' 且 未消费))
       ∪ subagentsRunning > 0 ∪ goalActive
```

- 「未消费」用整个读取窗口的助手行判断（不限于本次输入之后）：后台结果可能被后来的回合处理。
- 有在途 → 不结算：`entry.waiting_on = 'background'`、`entry.background = [{ kind, title, status, running_ms }]`、`entry.turn_ended_at ??= now`，classify 返回「继续等」。续接回合的开始与结束按既有循环跟踪，结束时重新走本判定。
- 无在途 → 按现状 `settle('completed')`，结果取 fresh 窗口最后一条助手正文（即最后一个续接回合的回复）。
- `failed` / `cancelled` 的结算不看在途工作（失败与取消是明确结论），但把当时观察到的 `background` 原样带进回执。
- `queue.items` / `pendingCommands`（排队输入）**不算**在途：排队消息属于别的操作（例如 mode=queue 的下一条任务），本次操作的边界仍止于下一条用户行。

### R18-3 等后台期间的节奏与两类提前返回

- 处于 `waiting_on: 'background'` 时，历史读取与状态读取按 `ZCODE_WAIT_BACKGROUND_POLL_MS`（默认 15000）的节奏进行，不沿用回合内的 4s 轮询加每轮 classify（attach→detail→detach ≈5s）。回到回合运行后恢复原节奏。
- `ZCODE_WAIT_BACKGROUND_MAX_MS`（默认 2700000 = 45 分钟）：连续处于等后台（没有回合在跑）超过该时长仍未结束 → 结束本轮驱动，立即向调用方返回 **checkpoint**：
  `{ status: 'working', checkpoint: 'background-running', background: [...], message: '后台任务仍在运行，任务未完成；用同一 operation_id 继续等待' }`
  句柄保持 working、可续等；checkpoint 送达后计时锚点重置为送达时刻（续等可再挂满一个周期）。目的：永不退出的后台进程（如 `npm run dev &`）不至于让调用方挂满 3 小时。
- `ZCODE_WAIT_BACKGROUND_CONSUME_MS`（默认 300000 = 5 分钟）：存在 `resultPending` 且未消费超过该时长（桌面没有被唤醒来处理结果）→ 返回
  `{ status: 'stalled', stall_reason: 'background-result-unconsumed', background: [...], hint: '后台任务已结束但 ZCode 未被唤醒来处理结果；发一条简短消息提醒它继续，然后用同一 operation_id 续等' }`
  句柄可续等：续等时状态从 stalled 恢复为 working，提醒消息开启新回合后继续跟踪，在该回合结束时重新判定。
- 透传：hub 的 `POST /v1/operations/wait` 原样返回这两个形态；`lib/bridge.mjs` 的分片循环遇到 `checkpoint`（任意值）或 `status === 'stalled'` **立即返回**，不进入下一片；`mcp/tasks-2663.mjs` 适配器同步支持（`stalled` 不得映射为 completed）。
- R17 的 3 小时追踪上限（`unknown/stale`）保持不变。

### R18-4 输入行滚出窗口后的续追（`lib/execution-wait.mjs`）

- 首次在窗口里看到本次输入行时，记录 `entry.input_created`（该用户行的 `created`，桌面时钟）与 `entry.input_row_id`；注册时若已知基准行，同时记录其 `created`。
- `sliceFresh`：输入行不在窗口、但已有 `input_created` → 用时间锚点切片：fresh = 窗口内 `created > input_created` 的行，止于下一条 `created > input_created` 的用户行；视同 `inputFound`。
- `boundary-scrolled-out` 只保留给「输入行从未出现过、基准行也不在窗口」的情形。
- 桌面 history 窗口上限约 77–80 条是既定事实：引擎不依赖更大的窗口，也不加分页 RPC。

### R18-5 与 R17 no-progress 的并存（`hub/hub-wait-engine.mjs`）

- 存在在途工作时不判 no-progress（判定条件追加「无在途工作」）。
- 后台摘要签名（workId 集合 / 各自 status / endedAt）发生变化时刷新 `_lastProgressAt`。

### R18-6 回执与文档

- 完成回执与 `GET /v1/operations/:id` 增加：`turns`（信息性：fresh 窗口内相邻助手行间隙 ≥5s 记为一个新回合，`turns = 1 + 间隙数`；不参与完成判定）、`background`（本操作期间出现过的后台工作：kind/title/status/startedAt/endedAt）、`preexisting_background`（登记前已在运行的：数量与标题，不阻塞完成）。未完成时带 `waiting_on` 与 `background`。
- `zcode_wait` 工具描述、SERVER_INSTRUCTIONS（各加一句）、`skills/zcode-bridge/SKILL.md`、README 中英、CLI `wait` 帮助：写明 completed 的含义，以及 `checkpoint` 与 `stalled` 的处理（都是用同一 operation_id 续等，不重发任务）。
- LOCAL-OPERATIONS 与 README 记一条已知限制：`zcode_read_session` 单次最多返回桌面历史窗口（约 77–80 条），更早的内容需要后续用 rowsRange 分页读取（本期不做）。

### R18-7 测试（受控夹具）

| # | 场景 | 断言 |
|---|---|---|
| a | 回合结束 + 后台 running → 后台结束 → 唤醒回合 → 结束 | 期间不出现 completed；最终 completed，`turns: 2`，正文为唤醒回合回复 |
| b | 两轮后台（测试失败→重跑→通过，同 8.10 时间线） | `turns: 3`，正文为最后一轮 |
| c | 后台 running 超过 `ZCODE_WAIT_BACKGROUND_MAX_MS` | 返回 checkpoint（working、可续等）；续等后任务结束 → completed |
| d | `resultPending` 未消费超过 `ZCODE_WAIT_BACKGROUND_CONSUME_MS` | 返回 stalled；新回合开始后续等 → completed |
| e | 登记前已在运行的后台工作 | 不阻塞完成，回执带 `preexisting_background` |
| f | `resultPending` 已被后续回合处理（助手行跨过 endedAt，或 endedAt 之后有新助手行） | 视为已消费，正常完成（覆盖探针 2 的形态） |
| g | 有在途工作时内容长期不变 | no-progress 不触发；在途清空且内容长期不变 → 仍按 R17 判定 |
| h | 失败 / 取消的回合带着 running 的后台工作 | 结算 failed / cancelled，回执带 background |
| i | 窗口滚动：任务 120 行、每轮只给最近 40 行 | 全程 working → completed，不出现 boundary-scrolled-out；输入行从未出现的旧用例仍转 unknown |
| j | 分片循环遇到 checkpoint / stalled | 立即返回给调用方 |
| k | 等后台期间的读取密度 | 单位时间的 readState 次数低于回合内节奏 |
| l | 真实形状 | 夹具的 backgroundWorks 条目字段与 8.10 地面真相一致 |

### R18-8 验收标准（部署后由 Codex 在生产执行）

后台探针（后台 `sleep 150` 后立即结束回合）：`zcode_wait` 必须跨过「回合 A 结束 + 150s 后台 + 唤醒回合」才返回，`completed`、`turns: 2`、正文为唤醒回合的回复；**不得在回合 A 结束时返回**。

## 8.12 0.8.2 返修清单（随 0.8.3 一起交付）

| # | 问题 | 要求 |
|---|---|---|
| F1 | upgrade 的 rsync 用相对路径，依赖进程 cwd（MCP 进程的 cwd 不是仓库根） | 仓库根由 `import.meta.url` 推导；rsync 源用绝对路径，spawn 固定 `cwd` 为仓库根；测试断言 argv 中的源路径均为仓库根下的绝对路径 |
| F2 | `zcode_list_devices` 的 compatibility 恒为 unknown | 读 `row.meta.version`；逐行给出 `compatibility`，顶层取所选设备（device 参数命中的行）否则 `is_default` 行 |
| F3 | `--yes` / MCP deploy 放行降级 | CLI 降级必须显式 `--allow-downgrade`；MCP deploy 永不降级（`upgrade-downgrade-refused`） |
| F4 | 版本相等时原因名为 `local-different` | 相等 → `up-to-date`；`local-different` 只用于无法按 semver 比较的不同版本串 |
| F5 | 版本相同但代码不同时无法部署 | 增加 `--force`（CLI）与 `force` 参数（MCP deploy，默认 false） |
| F6 | 部署后不执行服务器的 `release-cleanup.sh` | 部署成功后若 `/usr/local/bin/release-cleanup.sh` 存在则执行；失败不回滚部署，只在结果里标注 |
| F7 | `upgrade --check` 报「未知选项」 | `--check` 登记进 parseArgs；**补 CLI 层端到端测试**：临时 `ZCODE_REMOTE_HOME` + 本地假 hub，真实拉起 `node bin/zcode-remote.mjs upgrade --check` |
| F8 | hub 启动后不主动建连 | `server.listen` 后对全部已登记目标发起建连（`ZCODE_HUB_ALWAYS_RECONNECT=0` 时不做）；测试：hub 起来后无任何请求即 connected |
| F9 | 部署前无法预览将变更的文件 | 增加 `--dry-run`（CLI）：目标校验 + `rsync -azn --itemize-changes`，不执行 deploy.sh；MCP check 可带 `dry_run: true` 获取同一结果 |

版本统一 **0.8.3**（package.json / package-lock.json / bin / hub / mcp serverInfo；version-consistency 测试覆盖）。

### 交付约束

- R18 与返修分批提交。实现期间自测请**前台**运行：不要把测试放后台后结束回合（生产引擎在 0.8.3 部署前仍会在回合尾部返回 completed）。
- 完成后 `npm test` 全量通过；交付说明追加到本文档（8.13）。
- 0.8.3 的生产部署由 Codex 执行，并**使用修好的 `upgrade` 命令**，作为 F1–F9 的真实服务器验证。


## 8.13 0.8.3 交付（2026-12-09，R18 + 0.8.2 返修）

提交序列（每个提交对应一个需求批次，测试随批次走）：

| 提交 | 内容 |
|---|---|
| `c2c51a2` | R18-1：inspect 带在途工作（background/subagentsRunning/goalActive，同一 detail 快照不加 RPC）；夹具 setBackground 注入与快照透传（形状照 8.10 地面真相） |
| `fe15d63` | R18-4：输入行滚出窗口后按时间锚点（input_created）续追；sliceFresh 时间锚点切片视同 inputFound；注册带基准行 after_created；boundary-scrolled-out 保留给「输入行从未出现」 |
| `b4797f0` | R18-2：completed 结算前判在途工作（owned 后台 running / resultPending 未消费 / subagentsRunning / goalActive 任一在途 → waiting_on=background 不结算）；跨 auto-wake 续接回合；failed/cancelled 不看在途；turns / backgroundHistory / preexisting_background 落档 |
| `6cdf850` | R18-3：等后台读取节奏 `ZCODE_WAIT_BACKGROUND_POLL_MS`（默认 15s）；checkpoint（background-running，锚点送达重置）与 stalled（background-result-unconsumed）两类提前返回，句柄保持 working 可续等；bridge 分片循环立即透传；tasks/get 保持 working 不映射 completed |
| `c1164de` | R18-5：sweeper 与 R17 并存——waiting_on=background 的条目不判 no-progress；后台签名变化在引擎侧刷新 _lastProgressAt；classify 拿到无在途视图时解除等待态并作废连续锚点 |
| `04f2ea6` | R18-6：回执与 `GET /v1/operations/:id` 带 turns / background / preexisting_background / waiting_on；zcode_wait 工具描述、SERVER_INSTRUCTIONS、skill、README 中英、CLI wait help 写明 completed 含义与 checkpoint/stalled 处理；LOCAL-OPERATIONS 记 read_session 窗口上限（约 77–80 条） |
| `3afc59c` | R18-7：受控夹具场景 a/c/d/e/h（真实 hub 进程全链路）+ 引擎场景 b（两轮后台 turns=3）；夹具 setBackground 按官方快照 schema 补必填字段、新增 appendWakeReply |
| `384ea47` | F1/F3/F4/F5/F6/F7/F9：upgrade 返修（见下） |
| `e9536df` | F2：devices 兼容性逐行化 |
| `b6cd7fb` | F8：hub 启动后主动建连 |
| （版本提交） | 版本统一 0.8.3（package.json / package-lock.json / bin / hub / mcp serverInfo），version-consistency 测试通过 |

### R18 逐项证据

实现口径全部照 §8.10 地面真相：`backgroundWorks` 条目 `{workId, kind, title, status, startedAt, endedAt?, cancellable, anchorRowId}`；消费判定用整个读取窗口；`turns` 只做信息性（相邻助手行间隙 ≥5s 记一个新回合）。

- **R18-1**（`test/wait-background.test.mjs` 前 3 条）：inspect 从 8.10 形状快照带出三字段；`setBackground` 注入后 `emitSnapshot` 条目逐字段一致（含 anchorRowId）。**过程中的硬发现**：官方 store 对快照与 `state.updated` 增量做严格校验——backgroundWorks 条目缺 `anchorRowId`（required nullable）、子代理项缺 `subagentType`/`title`、goal 缺 `objective`/`iteration`/`verifications` 时**整帧被拒**，attach/send 统一 502「原 App 会话或连接已变化」；夹具注入层已按 `zcode-official.mjs` 的 lh/VD/ji schema 归一化。
- **R18-2/R18-4**（引擎测试 10 条）：回合结束+后台 running 不结算（waiting_on=background）；后台清空后 completed 且 result 取 fresh 末条助手正文；resultPending 被助手行跨过 endedAt → 已消费正常完成（探针 2 形态）、未消费 → 持续 working；subagents/goal 同门；登记前的后台不阻塞且入 `preexisting_background`；auto-wake 唤醒回合（无输入行）跨过后 `turns=2`、正文为唤醒回合回复；failed 结算带 running 后台照直结算且 background 照实入档；任务 120 行、每轮只给最近 40 行全程锚点续追到 completed 不出现 boundary-scrolled-out，输入行从未出现的旧用例仍转 unknown。
- **R18-3**（引擎 3 条 + `test/wait-slice.test.mjs` 1 条）：后台 running 超过 `ZCODE_WAIT_BACKGROUND_MAX_MS` → `status: working + checkpoint: background-running`（wait_timed_out=false，锚点重置为送达时刻，续等可再挂满一个周期）；resultPending 未消费超过 `ZCODE_WAIT_BACKGROUND_CONSUME_MS` → `status: stalled + stall_reason: background-result-unconsumed + hint`（句柄内部保持 working，提醒后唤醒回合 → completed）；等后台期间 readState 密度按 backgroundPollMs（600ms 窗口 ≤12 次 vs 回合内节奏 ≥30 次）；bridge 分片循环遇 checkpoint/stalled **单次请求立即透传**（不进入下一片）。
- **R18-5**（2 条）：有在途工作时内容长期不变 no-progress 不触发；在途清空且内容仍长期不变 → 仍按 R17 转 unknown/no-progress；后台签名 running→resultPending 刷新 `_lastProgressAt` 并重置计数。
- **R18-7**（`test/wait-background-stack.test.mjs` 6/6，真实 hub 进程 + 夹具）：场景 a 全链路（期间 GET 快照 working+waiting_on → 唤醒回合后 completed/turns=2/正文正确/background 入档）；c checkpoint HTTP 透传 + 续等再拿一次 checkpoint + 后台结束后 completed；d stalled HTTP 透传 + 提醒后 completed；e preexisting_background（count+titles）；h failed+last_error+background。
- **R18-8（生产验收）**：由 Codex 按 §8.11 执行（本轮不部署、不连生产）。

### F1–F9 逐项证据（`test/upgrade.test.mjs` 10/10 + `test/cli.test.mjs` + `test/multi-target.test.mjs` + `test/upstream-loss.test.mjs`）

| # | 实现 | 测试证据 |
|---|---|---|
| F1 | `repoRoot` 由 `import.meta.url` 推导；rsync 源 = SYNC_ITEMS 逐项 `path.join(repoRoot, item)`；`runProcess` 固定 `cwd=repoRoot` | F1/F6 测试断言每个源绝对路径且位于仓库根下、`rsyncCall.cwd === repoRoot` |
| F2 | hub listDevices 每行 `compatibility: desktopCompatibility(snap.desktopAppVersion)`；回执顶层取所选设备行否则 is_default 行；bridge 不再读 `row.version`，兜底 `row.meta?.version`；direct 行自带版本 | `test/multi-target.test.mjs`「F2 devices 兼容性」：A（4.2.0）= supported、B（无版本）= unknown、顶层随 is_default/所选切换 |
| F3 | 降级判定改为 `!allowDowngrade`（与 skipConfirm 分离）；CLI `--allow-downgrade`；MCP deploy 固定 `allowDowngrade: false` | skipConfirm + local-older → `upgrade-downgrade-refused`；allowDowngrade → 放行且执行 rsync；MCP 面 deploy 撞降级 → refused（零命令执行） |
| F4 | 相等 → `up-to-date`；不可比版本串 → `local-different` | `updateStatus('0.8.3','0.8.3')` → up-to-date；`('abc','1.2.0')`/`('1.2.0','dev-…')` → local-different |
| F5 | `force` 参数/`--force`：版本一致也重部署（already-up-to-date 分支加 `&& !force`） | 版本一致默认零命令执行；force=true → deployed:true |
| F6 | 部署+健康检查通过后 `ssh <host> 'test -x /usr/local/bin/release-cleanup.sh && … || echo release-cleanup-not-found'`；失败/不存在不回滚，结果 `cleanup:{ok,skipped}` + steps 标注 | 成功路径四步全 ok（rsync/deploy.sh/healthz/release-cleanup）；not-found 路径 deployed:true 且 cleanup.skipped:true |
| F7 | `--check/--force/--allow-downgrade/--dry-run` 登记进 parseArgs 布尔集合与 allowed keys | CLI 层 e2e（`test/cli.test.mjs`「F7 upgrade --check 端到端」）：临时 `ZCODE_REMOTE_HOME` + 本地假 hub，真实 `node bin/zcode-remote.mjs pair` 后 `upgrade --check` exit 0，回执 `action:check, hub:9.9.9, desktop:4.2.0, compatibility:supported, updateAvailableReason:local-older` |
| F8 | `server.listen` 回调内对 `targetStore.list()` 逐目标 `warmUpstream(contextFor(ref))`；`ZCODE_HUB_ALWAYS_RECONNECT=0` 时不做 | 受控夹具新增 `restartHub()`（只重启 hub 进程，dataDir/relay 不动）；测试：首轮连接 → 重启 → 只发只读状态查询即 `connected:true`（`reconnectAttempts:0`，desktopAppVersion 4.2.0） |
| F9 | `--dry-run` / MCP `dry_run:true`：目标校验 + `rsync -azn --itemize-changes`（同一条 argv，`-azn`），不执行 deploy.sh；返回 `action:'dry-run'` + `changes[]` | 注入测试：仅 1 条命令、`-azn`+`--itemize-changes`、changes 逐行、message 含「未执行部署」；MCP 面 check+dry_run 返回 changes |

### 全量回归

`npm test`：**250/250**（exit 0，81s）。分套：`test/wait-background.test.mjs` 18/18、`test/wait-background-stack.test.mjs` 6/6、`test/wait-slice.test.mjs` 5/5、`test/upgrade.test.mjs` 10/10、`test/upstream-loss.test.mjs` 8/8（含 F8）、`test/multi-target.test.mjs`（含 F2）、`test/cli.test.mjs`（含 F7 e2e）。自测全部前台运行（交付约束）。

### 未尽事项（如实标注）

- `workflowRuns` 形状本期未取证，未纳入在途判定（§8.11 明确不纳入）。
- `zcode_read_session` 的 rowsRange 分页读取未做（§8.11 R18-6 只要求记已知限制）。
- 0.8.3 生产部署由 Codex 执行并用修好的 `upgrade` 命令做 F1–F9 的真实服务器验证；`zcode_hub_update(action: deploy)` 打真实服务器的路径仍未实测（单测全注入），生产首用建议先 `--check` / `--dry-run`。

## 8.14 0.8.3 独立验收与生产验证（2026-12-09）

验收基线 4f70187，补充修复 75c8aee。审核覆盖 R18、F1–F9 的提交与实现、ZCode 最终交付和本机 Codex JSONL 执行记录。

### 完成判据与调用纪律

- completed 必须成功读取权威快照并确认没有需要等待的后台工作；快照失败、无效或超时保持等待。回合成功或文字静默不能替代此判据。
- background checkpoint 仅在 waiting_on=background 时触发，长前台任务不受该阈值影响。
- bridge 分片回执的 elapsed_ms 是本次调用累计时间，wait_budget_ms 是调用方总预算。
- upgrade 远端路径按 shell 参数引用；release-cleanup 使用 sudo -n，存在但执行失败与脚本不存在分别报告。
- 本任务之前的执行记录显示：旧句柄返回 boundary-scrolled-out 后，调用方改用了 sleep + read_session，并且在定时命令尚未退出时就读取会话。工具的 yield 只是暂时返回控制权，不是计时结束，也不是远端完成。后续正常路径只使用 send → 一次 zcode_wait；unknown 只表示追踪失败，不能据此宣称任务结束或重新发送进度插话获取新句柄。
- 已将上述完成判据覆盖进测试，原有允许静默兜底 completed 的测试改为保持 working。独立全量回归 **252/252，exit 0，74.4s**。输入行滚动 120 行、窗口仅 40 行的续追为受控测试证据；本次没有宣称该路径另做了生产长输出测试。

### 升级工具真实执行

从 /Users/lidongxin/Desktop/ydt 执行 bridge CLI（不在 bridge 仓库 cwd）：
upgrade --check 正确报告 local=0.8.3 / hub=0.8.2 / desktop=4.2.0；
upgrade --dry-run --yes 返回 15 项待变更（排除凭据和 data）；
upgrade --yes 返回 deployed=true，rsync / deploy.sh / healthz / release-cleanup 全部 ok。
线上 hub=0.8.3，容器 healthy，桌面 4.2.0 connected，系统盘余 1.8G；回滚镜像 rollback-20261209-v082。

### Codex 原生工具真实链路

operation_id = op_9b9ba2c1a0875f7406ac3484。只发送一次：后台 sleep 320，启动后结束回合，后台完成通知唤醒后回复。
随后只调用 **一次 zcode_wait(timeout_ms=10800000)**，实测阻塞 **350076ms**。
等待期间没有 read_session、重新发送或 guide 插话。执行环境的 wait(cell_id) 仅挂回同一个尚未完成的工具调用，不触发新的 ZCode MCP 请求。

后台 startedAt=1796801981954、endedAt=1796802301795（319841ms）。
首个助手回合结束时没有提前返回；后台结束后自动唤醒，最终返回：
status=completed、wait_timed_out=false、turns=2、result.text=R18后台续跑验收通过。
生产证据保存本地 .local/r18-live-acceptance.json。
完成后一次 read_session 核对：只有一条探针用户输入，助手启动回执及唤醒后最终回复；会话 idle。

### 客户端版本与证据边界

当前 Codex 常驻 MCP 进程在升级前已启动：本次原生回执的 elapsed_ms=109984 / wait_budget_ms=240000 仍是旧客户端末片统计。350076ms 为外层工具调用的墙钟计时，不能把末片值当总耗时。
新启动 CLI 读取同一句柄的缓存结果，elapsed_ms=186、wait_budget_ms=10800000，正确表示该次缓存读取耗时与预算。重新加载 MCP 后新客户端描述及累计统计生效；本次后台续跑等待已经通过，无须为等待本身重启服务端。

resultPending 的消费识别依赖助手行与 endedAt 的时间关系，turns 是估计字段；它们不能证明任意业务验收已通过。completed 后仍需验收交付。持续服务进程、未消费结果等按 checkpoint/stalled 返回可续等状态，不承诺所有工具调用永不提前返回。

## 8.15 0.8.4 交付（2026-12-09，R19：review 收口 A–D）

提交序列（基线 ee122eb，75c8aee 的五项修复全部保留、未重复实现）：

| 提交 | 内容 |
|---|---|
| `3ede599` | R19-A：dry-run 独立于部署决策——预览分支移到 already-up-to-date/降级门之前，版本相等或本地较旧也能只读预览（`-azn --itemize-changes`，零 deploy.sh/cleanup 写操作）；CLI `--dry-run` 与 MCP `dry_run:true` 分支不再需要 `--force`/`--allow-downgrade` |
| `b7a8196` | R19-B：cleanup 异常不改变部署结论——exec reject（超时/SSH 中断/启动失败）捕获并标注 `cleanup.ok=false + error`（超时标 `cleanup-timeout`），退出非零标 `exitCode`，脚本缺失标 `skipped`；部署结论恒 `deployed:true`，不重跑部署；steps/cleanup 不携带凭据 |
| `8e5b3f4` | R19-C：`zcode_hub_update` 的 `force`/`dry_run` 按布尔校验——显式 `false` 与省略等价，数字/字符串/null 仍拒 `invalid-arguments`；action 校验、deploy 环境开关、降级保护不变 |
| `a752fcc` | R19-D：SSH preflight——任何 rsync（含预览）前把远端部署与已配对 hub 绑定：远端读 `hub/admin.token`（或 `hub/.env` 的 `ZCODE_HUB_ADMIN_TOKEN`）只回传 SHA-256 指纹，与本地已配对 admin token 指纹比较；不匹配/远端文件缺失/SSH 失败/exec 失败/参数形如选项注入（`-` 开头、含换行）→ `upgrade-incorrect-hub`，零 rsync、零 deploy、零 cleanup；令牌明文不进 argv、不入日志；`preflight`/`exec` 可注入，bridge 增加 `upgradePreflight` 注入点 |
| `68610ae` | 版本统一 0.8.4（package.json / package-lock.json / bin / hub / mcp serverInfo，version-consistency 通过）；README 中英升级流程同步（dry-run 独立预览、SSH 身份绑定、cleanup 只标注）+ CLI upgrade help |

### 逐项测试证据

- **R19-A**（`test/upgrade.test.mjs`「R19-A」）：版本相等 → `action:'dry-run'` + changes，`alreadyUpToDate` 不再出现；本地较旧（降级差异）→ 同样可预览且 `updateAvailableReason:'local-older'`；两次预览 exec 均为 `rsync -azn --itemize-changes` 且 `cwd === repoRoot`（绝对源路径）；调用数恰 2——零 deploy.sh、零 cleanup。
- **R19-B**（「R19-B」）：四态全部 `deployed:true`——① exec reject（`upgrade-timeout` → `cleanup.error:'cleanup-timeout'`；普通 Error → error 带原因）② 退出非零 → `cleanup.exitCode:3`、`skipped:false` ③ 脚本缺失 → `cleanup.skipped:true` ④ 成功 → `cleanup.ok:true`；steps/cleanup JSON 不含管理令牌明文。
- **R19-C**（`test/bridge.test.mjs`「R19-C」）：`{}`/`force:false`/`force:true`/`dry_run:false`/`dry_run:true` 全部通过；`0/1/'false'/'true'/'yes'/null/{}` 对两个字段都拒 `invalid-arguments`；`action:'reboot'` 仍拒。
- **R19-D**（「R19-D/preflight 行」「R19-D/拒绝路径」「R19-D/.env 兜底」）：指纹匹配 → 放行且 `steps[0].name==='preflight'`、preflight ssh 先于 rsync、脚本含 `hub/admin.token` 与 `sha256sum`、令牌明文不在 argv/steps；不匹配/MISSING/退出非零/exec reject → `upgrade-incorrect-hub` 且零 rsync；`ssh:'-oProxyCommand=evil'`、`remoteDir` 含换行 → exec 调用数为 0（在 exec 之前被拒）；`adminToken:null` 拒绝；`.env` 兜底分支指纹一致即放行。

### 全量回归（原生后台任务）

按 R19 交付约束，最终 `npm test` 用 ZCode 原生后台任务机制运行（`exec_0399b793-7730-4286-984c-38ad45686d18`），提交后启动、结束回合等通知，唤醒后查结果：**258/258 通过（exit 0，84.5s）**——252（含 75c8aee 的 0.8.3 基线）+ R19-A/B/C/D 新增 6 条。测试期间无 sleep 探针、无空等待。

### 与 Codex 验收的衔接

Codex send 一次并用同一 `zcode_wait` 跨整个修复与后台测试续接，收到本交付后验收；生产部署由 Codex 执行（preflight 在真实服务器上的首次运行即 R19-D 的真实路径验证，建议先 `--check` / `--dry-run`）。未尽项：无新增遗留（0.8.3 的 deploy 真实路径未实测一项由本次部署动作覆盖）。

## 8.16 R19 独立验收与真实开发等待（2026-12-09）

### MCP 重新加载

用户重启 Codex 后，本会话工具发现包含 13 个 zcode_bridge 工具。zcode_wait 描述与 namespace instructions 已包含后台续接、checkpoint、stalled 语义；原生 zcode_hub_update(action=check) 返回 local=hub=0.8.3、desktop=4.2.0、up-to-date，确认重启加载了 0.8.3 客户端。

### 一次等待覆盖实际开发

修复方案 docs/REVIEW-R19-20261209.md（ee122eb）已投递原会话。
operation_id=op_e9eea5f345baf1d9ecd2e578，input_id=d83d4e33-a37f-4929-94b0-77e273bec8b7。
一次 send(wait_seconds=0) 后仅调用一次 zcode_wait(timeout_ms=10800000)：
- 外层调用墙钟耗时 799970ms；回执 elapsed_ms=799952、wait_budget_ms=10800000，累计耗时正确。
- 最终 completed、wait_timed_out=false，正文为 0.8.4 R19 的最终交付（6 个阶段提交、全量测试结果）。
- 等待期间没有 read_session、sleep 定时查询、guide 插话或重复发送任务。执行环境 wait(cell_id) 只恢复同一个挂起脚本，并不调用新的 ZCode 工具。
- ZCode 实际修复 R19-A/B/C/D，并原生后台运行 npm test。后台 exec_0399b793 的 startedAt=1796804644999、endedAt=1796804730564；结果通知自动唤醒后继续写文档、提交和最终回复。
- 完成后才读取历史验收，session=idle。回执带 preexisting_background.count=1，正确识别上一轮遗留的已结束后台探针，不阻塞本任务。
- turns=40 为消息时间间隔的估算值，不表示实际执行了 40 个 agent 回合。工具说明与 skill 已明确它不参与完成判定。
- 证据：.local/r19-real-work-acceptance.json。

### 代码与测试

审查 3ede599 / b7a8196 / 8e5b3f4 / a752fcc / 68610ae / 210e7f6。
四项修复按方案实现，75c8aee 的完成判据、checkpoint 门控、elapsed 累计保护保留。
独立 npm test **258/258，exit 0，76.6s**（252 基线 + 新增 6 条），git diff --check 通过。
00782dc 修正文档测试基线与 turns 的描述，无运行逻辑变更。
cleanup 错误分支、降级预览与非法布尔值由离线行为测试覆盖，没有在生产人为破坏清理程序。

### 真实升级入口验收

从 ydt 工作目录执行最新 bridge CLI：
- upgrade --check：local=0.8.4、hub=0.8.3、desktop=4.2.0。
- upgrade --dry-run：真实 SSH 指纹绑定通过，返回 7 项预览，未部署。
- upgrade --dry-run --remote-dir /opt/zcode-bridge-r19-nonexistent：exit 1、upgrade-incorrect-hub，preflight 拒绝，未进入 rsync。
- upgrade --yes：preflight / rsync / deploy.sh / healthz / release-cleanup 五步全部 ok，hub=0.8.4、deployed=true；容器 healthy；磁盘余 1.8G。回滚镜像 rollback-20261209-v083。
- 部署后从 ydt 新启动真实 stdio MCP：initialize serverInfo.version=0.8.4；tools/list=13；tools/call zcode_hub_update(action=check,dry_run=true) 在同版本下正确返回 action=dry-run、changes=[]、deployed=false；force=false,dry_run=false 被接受，返回 action=check、ok=true。此项为新子进程的验证，不冒称已启动的 Codex MCP 进程会热替换其模块。
- ~/.codex/skills/zcode-bridge/SKILL.md 已同步 turns 的估算说明；本机 MCP 配置未修改。

## 8.17 0.9.1–0.9.5 交付与独立验收（R21 / R22 / R23 / R24，2026-12-09）

### 交付

| 版本 | 提交 | 内容 |
|---|---|---|
| 0.9.1 | `076b4d5` `7f830fb` `3594d8a` `e2b8834` | R21：waiter 各自遵守预算、驱动可中止并到点交还句柄；bridge 分片硬上限；hub 读取单任务上限与 `[wait]` / 慢任务 / `[loop]` 观测 |
| 0.9.2 | `db044cd` `ff8d714` | R22：空正文的已完成助手行也是稳定样本，错误回合结算 `failed` |
| 0.9.3 | `93e5041` `ee4cac5` | R23：驱动接管按完整预算核算，消除预算过半后分类超时引发的无休眠空转；监听器用完即摘 |
| 0.9.4 | `4f6526b` `19b09c2` | 终止信号与退出码落 `[life]` 日志 |
| 0.9.5 | `37a6719` `cbbc25d` | R24：回合进行中的界面插话不是回合边界——运行中的前台工作由本次输入发起时继续等待并跨过插话行，结果取回合最后一条输出 |

### 测试

全量 `npm test` 300/300（R20 的 290 + R21 6 条 + R22 3 条 + R23 1 条）；0.9.5 为 309/309，PW 受控 80/80（2026-12-09 20:58 至 12-10 00:08 按 A→J 顺序执行）。回归用例在撤掉对应修复时均失败：R21 的驱动者到点（`execution-wait.test.mjs` P3 交还扫描面、`wait-no-progress.test.mjs` R17-a 在驱动不可中止时失败）；R22 空正文 2 条；R23「预算过半后分类 0 次」。

### 真实链路（原生 zcode_wait，默认设备）

| 版本 | 场景 | 桌面完成 → Hub 识别 | 结果 |
|---|---|---|---|
| 0.9.2 | 错误回合句柄 `op_fbfa10bc…` | 上游 ake_code 通道 503，桌面 19:45:08 结束 | 19:52:15 部署后首次续等 4.2 秒返回 `failed` + `last_error` |
| 0.9.2 | 真实复审任务 `op_ef7ac26f…` | 20:02:52.980 → 20:03:12.086（+19.1 秒） | 单次挂起 563.5 秒 `completed`，期间模型用量 0 条 |
| 0.9.3 | 后台清理后的续接回合 `op_c8055b7a…` | 20:34:35.691 → 20:34:49.778（+14.1 秒） | `completed` |
| 0.9.4 | 前台三次全量测试 `op_0f75772d…` | 20:43:03.141 → 20:43:20.421（+17.3 秒） | 单次挂起 287.0 秒 `completed`，期间模型用量 0 条 |
| 0.9.5 | T1（前台 110 秒）+ guide + T2（queue）等三组，`op_28f7988324f7f641e5fe95c0` 等 | 12-10 00:17:24.832 → 00:17:48.248（+23.4 秒） | 不通过：T1 句柄取到插话前的工具调用行；T2 / T4 / T6（queue）从未执行却报 `completed`。记录在 `.local/acceptance-r24-20261210/NOTES.md`，进入 R25（§8.18） |

预算遵守：`zcode_wait(1000ms)` 1.03 秒返回、`zcode_wait(5000ms)` 5.04 秒返回。0.9.3 / 0.9.4 上线后 Hub 日志无 `[loop]` 卡顿、慢任务、heartbeat-timeout。根因与证据见 `docs/WAIT-RETURN-R21-20261209.md`。

### 独立复审

ZCode 对 `076b4d5` `7f830fb` `3594d8a` `db044cd` 的只读复审结论为通过，附两条论证为不影响正确性的观察（在途 classify 无法取消但幂等；迟到 detach 至多造成一次性 classify blocked，下个分片自愈）。


## 8.18 0.9.6 交付与验收（R25，2026-12-10）

根因、官方契约依据与现行回执见 `docs/QUEUE-STEER-R25-20261210.md`。本版由 Codex 实现：ZCode 的 `ake_code` 通道额度用尽（403），未派发。

### 交付

| 编号 | 内容 | 位置 |
|---|---|---|
| R25-A | 插话行按行元数据恒不作回合边界；归属按全部在途工作比对 | `lib/terminal.mjs`、`lib/execution-wait.mjs` |
| R25-B | 延迟输入在输入行落盘前不结算：`stalled / queue-held`、`stalled / queue-stuck`、`failed / queued-input-dropped` | `lib/execution-wait.mjs`、`lib/session-service.mjs`、`hub/hub-wait-engine.mjs` |
| R25-C | 发送撞上游换代：`upstream-reconnecting` / `send-unconfirmed` | `lib/session-service.mjs` |
| R25-D | hub 传输下 codex 角色的 queue 由 hub 排队（落盘、同会话串行、空闲后发出） | `hub/server.mjs` |
| R25-E | `input_required` 可恢复：作答后同句柄续等回到等待 | `lib/execution-wait.mjs` |

提交：`1de2716`（修复、测试、工具描述与 README / skill 口径）、`c39e843`（`GET /v1/operations/:id` 补排队等待态）。

### 测试

全量 `npm test` 331/331（`c39e843`，114 秒）：309 + `test/wait-queued-input.test.mjs` 12 条 + `test/wait-interjection.test.mjs` 5 条 + `test/hub-deferred-queue.test.mjs` 5 条。撤掉对应修复时用例失败：去掉 R25-B 守卫 → 4 条；恢复 `input_required` 旧缓存 → R25-E；关掉 hub 排队入口 → 4 条。

PW 受控 80/80：2026-12-10 01:25–02:00 按 A→J 顺序在 `c39e843` 上逐组首轮全过（A3 / B8 / C8 / D10 / E6 / F7 / G12 / H9 / I10 / J7），无重试；80 份 `record.json` 的 `gitSha` 均为 `c39e843`。逐条证据在 `.local/mobile-native/pwc-20261204T103-vzyn/PW-*/attempt-*`，汇总日志 `.local/acceptance-r25-20261210/pw-full.log`。

### 部署与生产探针

- 01:14 由 ydt 目录执行 `upgrade --check / --dry-run --yes / --yes`：preflight / rsync / deploy.sh / healthz / release-cleanup 五步全过，hub 0.9.5 → 0.9.6（`1de2716`），容器 healthy（镜像 `af1e0cb99d10`），`capabilities.deferredQueue: true`，desktop 4.2.0 connected；回滚镜像 `rollback-20261210-v095`（`d754fae74f67`）。
- 02:00 `upgrade --force --yes`（同版本、代码不同）重新部署 `c39e843`：五步全过，容器 healthy（镜像 `40dcf716177a`），三台设备上游重连完成；回滚镜像 `rollback-20261210-v096-r25`（`af1e0cb99d10`，即 `1de2716`）。
- 探针（01:15:27，会话空闲，`mode: queue`）：回执 `delivery: startNow`、桌面 ack 受理，句柄 `op_4cc5974995d41bde71a7e4ee`。01:15:28 桌面回合失败（`ake_code` 403「用户额度不足」）；`zcode_wait(180000)` 81 毫秒返回 `failed` + 结构化 `last_error`，Hub 日志 `[wait] … status=failed elapsed=2ms`。上游 403，没有模型用量。失败发生在受理后 0.8 秒，本探针只覆盖空闲直发与错误回执。

### 生产复测

两项都在 0.9.7 上完成（R25-A 见 §8.19 的 run3 / run7，R25-D 见 §8.19 的 run4 / run9）。复测中发现并修复了排队任务与前一任务后台续接交错时的结果归属问题，见 `docs/RUN-ATTRIBUTION-R26-20261210.md`。

## 8.19 0.9.7 交付与验收（省略 mode 跟随会话设置 + R26 运行归属，2026-12-10）

`zcode_send_message` 省略 `mode`（或 `mode: auto`，新默认）时跟随会话自己的「交互行为」设置。结果归属与在途工作的现行口径见 `docs/RUN-ATTRIBUTION-R26-20261210.md`。本版由 Codex 实现。

### 交付

| 内容 | 位置 |
|---|---|
| `resolveSendMode`：按发送前的权威快照解析投递方式；显式 `send / queue / guide` 原样返回 | `lib/session-service.mjs` |
| `submitSend`：auto 落到排队且由 hub 持有时返回 `held`，不向桌面发送；桌面队列里还有未发出的输入时回执 `desktop-queue-pending`（附 `queue` 与 `hint`） | `lib/session-service.mjs` |
| `handleSend`：省略或未知 `mode` 按 `auto` 处理，codex 角色的 `held` 转入 hub 排队；回执带 `routing` | `hub/server.mjs` |
| `state()` 带出 `inputRouting` 与 `followupMode`；`zcode_read_session(include_state)` 同源 | `lib/session-service.mjs` |
| 工具描述、`SERVER_INSTRUCTIONS`、CLI、README 与 skill：省略 mode 跟随会话设置 | `mcp/tools.mjs`、`lib/bridge.mjs`、`bin/zcode-remote.mjs`、`README.md`、`README.en.md`、`skills/zcode-bridge/SKILL.md` |
| R26 运行归属：结果行与在途工作按「本次输入发起的运行」取 | `lib/execution-wait.mjs`、`lib/terminal.mjs` |

| 会话状态（发送前的快照） | 省略 mode 的投递 | 回执 |
|---|---|---|
| 空闲 | 立即发送 | `mode: send`、`delivery: startNow` |
| 运行中，会话设为「引导」 | 插话当前回合 | `mode: guide` |
| 运行中，会话设为「队列」（或压缩中 / Goal 校验中 / 队首编辑中） | hub 排队，会话空闲后发出 | `mode: queue`、`delivery: deferred` |
| 等待交互回答 | 按 send 提交 | `awaiting-input` + `pending` |
| 桌面队列里还有未发出的输入，或队列暂停待选择 | 不发送 | `desktop-queue-pending` + `queue` + `hint` |

回执的 `mode` 是实际投递方式，`routing` 是会话自己的路由（`startNow / enqueue / guide / choice`）。显式 `send / queue / guide` 的行为与 0.9.6 相同。

提交（main）：`f65c009`（省略 mode 跟随会话路由）、`a1bb1b8`（README / skill / 工具描述）、`1482d9a`（hub 按提交时的同一份快照决定 auto 是否交给 hub 排队）、`c7a1a32`（派发器注释）、`2b45b96` 与 `809074c`（R26）。

### 测试

`test/send-auto-mode.test.mjs` 12 条（服务层 8 + 受控栈 hub 链路 4）；`test/wait-run-attribution.test.mjs` 14 条。全量 `node --test --test-concurrency=3 test/*.test.mjs` 357/357（331 + 12 + 14，206 秒）。同机默认并发的 `npm test` 在当天负载（load average 100–240）下有 1–3 条起真实 CLI 子进程的用例超出时限（`test/cli.test.mjs` 单独运行 10/10）。

### 部署

- 10:55 首次部署 `a1bb1b8`（镜像 `b46c9944de3c`）；11:08 `upgrade --force --yes` 部署 `1482d9a`（镜像 `6e730ea3c422`）；12:00 部署 `2b45b96`（镜像 `421014b6cbab`）；12:12 部署 `809074c`（镜像 `599b4ce129f0`，12:12:02 启动）。每次 preflight / rsync / deploy.sh / healthz / release-cleanup 五步全过，容器 healthy，`compatibility: supported`，`capabilities.deferredQueue: true`。回滚镜像 `rollback-20261210-v096-final`（`40dcf716177a`，0.9.6 `c39e843`）。系统盘余 1.7G。

### 生产探针（CLI 经 hub，`opencode-go-messages/deepseek-v4.1-flash`）

会话 `sess_cbc7de7c-e525-4d8d-9967-f3faa4772221`（11:09–11:15，`1482d9a`，交互行为 = 队列）与 `sess_32e89986-1ca0-4b3a-9186-0a290e6f8a69`（12:04–12:16），测后都已归档。原始回执在 `.local/acceptance-auto-20261210/`。

| 构建 | 场景 | 回执 | 结果 |
|---|---|---|---|
| `1482d9a` | 空闲省略 mode（A2） | `mode: send`、`routing: startNow`、`delivery: startNow` | 句柄 `op_405f63ac…` 挂起 32.3 秒 `completed` |
| `1482d9a` | A2 运行中省略 mode（B2） | `mode: queue`、`routing: enqueue`、`delivery: deferred`；Hub 日志 11:09:34 登记 → 11:09:48 发出 | 句柄 `op_a8cd0beb…` 挂起 16.1 秒 `completed`；这个构建上结果取到了 A2 的续接输出（R26 修复，复测见下面 run4 / run9 两行） |
| `1482d9a` | A3 运行中显式 `guide`（G） | `mode: guide`、`delivery: startNow`，插话行 `steer: true` | 插话句柄 `op_4ddb95d6…` 挂起 56.0 秒、原任务句柄 `op_986faad0…` 都 `completed`，结果「A3 完成」 |
| `2b45b96` | A4 运行中省略 mode（B4），会话设置 = 队列（run4） | B4：`mode: queue`、`delivery: deferred`，12:04:21 登记 → 12:04:41 发出 | A4 句柄 `op_aec7b70b…` 挂起 56.0 秒 → 「A4 完成。」；B4 句柄 `op_9aff3aa9…` → 「B4 完成。」 |
| `809074c` | A5 前台回合结束后显式 `guide`（G5）（run7） | 受理为插话，行带 `steer: true` | G5 句柄 `op_3f604b27…` 挂起 57.9 秒、A5 句柄 `op_9e139616…` → 「A5 完成。」 |
| `809074c` | A4′ 运行中省略 mode（B4′），会话设置 = 引导（run8） | `mode: guide`、`routing: guide` | 两个句柄 `op_869ef09b…`、`op_16f332ee…` → 该运行的最后一条输出「A4 完成。」 |
| `809074c` | A6 运行中显式 `queue`（B6）（run9） | `delivery: deferred`，12:15:49 登记 → 12:16:00 发出 | A6 句柄 `op_7e498120…` 挂起 55.3 秒 → 「A6 完成。」；B6 句柄 `op_26c4b54f…` → 「B6 完成。」 |

R25-A（插话后取运行的最后一条输出）与 R25-D（忙时 hub 排队、空闲后发出、两个句柄各拿自己的回复）的生产复测随本版完成。
