# R26：运行归属——排队发出的任务与前一任务的后台续接交错时，各句柄拿各自的结果（0.9.7）

日期：2026-12-10。生产 Hub：0.9.7。提交（main）：`2b45b96`（按运行归属取输出行与在途工作）、`809074c`（插话句柄连带所在运行的后台工作）。

## 生产实测事实（0.9.7 `1482d9a`，2026-12-10 11:09–11:15）

会话 `sess_cbc7de7c-e525-4d8d-9967-f3faa4772221`（交互行为 = 队列），模型 `opencode-go-messages/deepseek-v4.1-flash`，CLI 经 hub。原始回执：`.local/acceptance-auto-20261210/run2/`。

| 时刻 | 桌面落盘 | 说明 |
|---|---|---|
| 11:09:29.827 | 用户行 A2（`sleep 25` 放后台，结束后回复「A2 完成」） | 会话空闲，省略 mode → 立即发送 |
| 11:09:29.890–11:09:36.652 | 助手行：工具调用，启动后台工作 `exec_6e11e635…` | A2 的前台回合 |
| 11:09:36.667–11:09:38.645 | 助手行「等待 25 秒计时完成。」 | A2 的前台回合结束，后台工作仍在跑 |
| 11:09:34 | B2 受理为 hub 排队（`delivery: deferred`） | 会话忙；11:09:48 hub 在会话空闲时发出 |
| 11:09:49.183–11:09:50.916 | 用户行 B2 → 助手行「B2 完成」 | B2 的回合 |
| 11:10:01.494 | 合成用户行（`source: background_task`、`originMeta.workId: exec_6e11e635…`，界面历史不返回） | 后台工作结束，时间与 `endedAt` 相同 |
| 11:10:01.529–11:10:04.478 | 助手行「A2 完成」（父行 = 上面这条合成行） | A2 的续接回合 |

`1482d9a` 的回执：A2 的句柄 `op_405f63ac…` 返回「等待 25 秒计时完成。」，停在续接之前；B2 的句柄 `op_a8cd0beb…` 返回「A2 完成」——边界切片把 B2 输入行之后、下一条用户行之前的全部输出当成了 B2 的结果。

## 官方落库形状（依据）

来源：官方桌面安装包内的源码（本机解包于 `/tmp/zcode-web-build/repo`，提交 `6ee88b6`；桌面 4.2.0）、本机落库 `~/.zcode/cli/db/db.sqlite` 与历史接口原始行。

| 事实 | 位置 |
|---|---|
| 助手行带 `parentID`，指向发起这段输出的用户行；历史接口以 `info.parentMessageId` 返回 | `apps/zcode-cli/packages/contracts/src/interfaces/session-store.port.ts:418`；历史接口实测 |
| 后台工作结束时落下一条合成用户行（`metadata.source: background_task`、`originMeta: { backgroundSource, workId, title }`、`visibility: model-only`），其 `anchor.turnId` 是启动该工作的回合；其后的助手行以它为父行 | `apps/zcode-cli/packages/bootstrap/tests/transcript-hydration.test.ts:2047`（BG36）、`packages/shared/src/conversation-message-projection-policy.ts:179` |
| 界面历史不返回合成行（`synthetic` / `model-only` 被过滤） | vendored `renderer.mjs` 的 `history` 过滤；实测续接行的父行 id 不在返回的历史里 |
| 快照 `backgroundWorks` 条目带 `workId / startedAt / endedAt / status`，工作结束后条目保留一段时间 | `packages/shared/src/zcode-protocol-v4/snapshot.ts:400` |

## 修复

| 编号 | 根因 | 修复 |
|---|---|---|
| R26 结果归属 | 把「本次输入之后、下一条用户行之前的全部输出」当作本次的结果：后来发出的任务的切片会围进前一任务后台续接回合的输出；前一任务的切片又在下一条用户行处截断，丢掉自己的续接输出 | `lib/execution-wait.mjs` 的 `attributeRun` 按父链给窗口里每条行定运行归属；父行不在窗口里的行是续接回合，归到「结束时刻紧贴该行、其间没有别的输出」的后台工作，再归到启动它的运行。`rowsOfRun` 取本次运行的输出行：切片内别的运行的行剔除，切片之后本次运行的续接行补进来 |
| R26 在途工作归属 | 判定「本次任务留下的在途工作」只看 `startedAt ≥ input_created`：后来发出的任务自己启动的后台工作也被算进来，前一个句柄跟着等 | 归属可得时按「工作开始时正在进行的运行」判定；插话句柄连带它插入的那次运行的工作 |
| R26 结算前复核 | 续接回合刚出现时，它的工作要到权威快照才带 `endedAt`，读取历史时的归属还不完整 | 结算前按最新工作列表重算，输出行与读取时不一致就不结算，下一轮按新归属重新确认静默 |
| R26 回合收口 | 窗口末行属于别的运行而切片里没有用户新输入时，会话级 running 属于别的回合 | 本次输出行的末行不是窗口末行 → 本次回合按已收口处理 |

实现位置：`lib/terminal.mjs`（`summarizeMessage` 带出 `parentId`；`publicSummary` 在工具回执里去掉这个内部字段）、`lib/execution-wait.mjs`（`attributeRun`、`rowsOfRun`、`resultRows`、`ownedWork`、结算前复核）、`hub/server.mjs` 与 `lib/bridge.mjs`（读会话回执走 `publicSummary`）。

行不带父行 id（旧桌面 / 夹具）时沿用边界切片。

## 现行行为

一次运行 = 一条真实用户输入发起的回合 + 回合内的插话 + 它留下的后台工作触发的续接回合。句柄的结果是它所属运行的最后一条输出，在途工作同样按运行计。

| 场景 | 各句柄的结果 |
|---|---|
| A 的后台工作仍在跑时发出 B（hub 在会话空闲时发出），B 回复后 A 的后台结束并续接 | A → A 的续接输出；B → B 自己的回复 |
| A 运行中插话 G（前台回合进行中或刚结束后到达） | G 与 A 都返回该运行的最后一条输出 |
| A 结束后 B 自己启动了后台工作 | A 不等 B 的工作，按自己的输出结算 |
| 登记前已在运行的后台工作在本次之后续接 | 不计入任何后来的句柄 |
| 后台结果被当时正在跑的回合消化（没有独立的续接回合） | 输出留在那个回合里，原句柄返回自己之前的最后一条输出 |

## 测试

`test/wait-run-attribution.test.mjs` 14 条：摘要行父行 id 与工具回执；生产行序复刻（run2、run3）；登记前已在运行的后台工作的续接；工作结束与续接行之间隔着别的输出；R24 已确认的插话；行不带父行 id；引擎级 6 条（交错时两个句柄各拿各的、结算前按最新工作列表重算、别的运行的续接回合在前台跑不挡结算、后来任务的后台工作不计入、插话晚于前台回合结束时连带同一次运行的后台工作、自己的后台工作照旧等）。

撤掉对应修复时用例失败：输出行改回边界切片 → 3 条；在途工作改回只看时间 → 1 条；插话句柄不连带所在运行的工作 → 1 条。

全量 `node --test --test-concurrency=3 test/*.test.mjs` 357/357（343 + 14，206 秒）。同机默认并发的 `npm test` 在当天负载（load average 100–240）下，起真实 CLI 子进程的用例有 1–3 条超出 5–20 秒时限（`test/cli.test.mjs` 单独运行 10/10，`--test-concurrency=3` 下全过）。

## 生产复测（0.9.7，2026-12-10 12:04–12:16）

临时会话 `sess_32e89986-1ca0-4b3a-9186-0a290e6f8a69`（测后已归档），同一模型，CLI 经 hub。原始回执在 `.local/acceptance-auto-20261210/run4/`、`run7/`、`run8/`、`run9/`。

| 构建 | 场景 | 回执 | 结果 |
|---|---|---|---|
| `2b45b96` | A4（后台 `sleep 25`）运行中省略 mode 发出 B4，会话设置为队列 | A4：`mode: send`、`routing: startNow`；B4：`mode: queue`、`routing: enqueue`、`delivery: deferred`，12:04:21 登记、12:04:41 hub 在会话空闲时发出 | A4 的句柄 `op_aec7b70b…` 挂起 56.0 秒 `completed`，结果「A4 完成。」；B4 的句柄 `op_9aff3aa9…` `completed`，结果「B4 完成。」 |
| `809074c` | A5（后台 `sleep 25`）前台回合结束后显式 `guide` 发出 G5 | G5 受理为插话（`delivery: queue`，行带 `steer: true`） | G5 的句柄 `op_3f604b27…` 挂起 57.9 秒 `completed`，A5 的句柄 `op_9e139616…` `completed`，结果都是「A5 完成。」 |
| `809074c` | A4′ 运行中省略 mode 发出 B4′，会话设置为引导 | B4′：`mode: guide`、`routing: guide`（跟随会话设置插话） | 两个句柄 `op_869ef09b…`、`op_16f332ee…` 都 `completed`，结果都是该运行的最后一条输出「A4 完成。」 |
| `809074c` | A6（后台 `sleep 25`）运行中显式 `queue` 发出 B6 | B6：`delivery: deferred`，12:15:49 登记、12:16:00 发出 | A6 的句柄 `op_7e498120…` `completed`，结果「A6 完成。」；B6 的句柄 `op_26c4b54f…` `completed`，结果「B6 完成。」 |

生产原始行佐证：续接行「A4 完成。」「A5 完成。」的 `parentMessageId` 不在历史接口返回的行里；它们与其后台工作的 `endedAt` 相差 15–18 毫秒。Hub 日志无 `[loop]` 卡顿、慢任务或 heartbeat-timeout。

## 已知边界

- 行不带父行 id 的旧桌面沿用边界切片。
- 父行不在窗口、又找不到对应后台工作的续接行（工作已不在快照里，或不是后台触发的 model-only 回合）：切片内的按既有口径算作本次输出，切片之后的不计入。
- 后台结果被当时正在运行的别的回合消化时，输出属于那个回合，原句柄返回自己之前的最后一条输出。
- 续接行与其后台工作之间隔着别的回合的输出时不下归属结论；同一批多个后台工作唤醒时归到最后结束的那个工作的运行。
- 本次运行没有任何输出行、窗口里只有别的运行的行时，句柄保持 working；hub 上由无进展判定（默认 10 分钟）转 `unknown / no-progress`。
