# R28（0.10.0）验收记录

日期：2026-12-10。交付：ZCode 开发会话（`18ab639` Goal 工具、`e619f4d` 排队统一入口、`6003f89` 手机队列面板、`d343047` 文档）。验收与修正：Codex（`fb73997` 构建信息、`fed7849` + `53b6c50` 浮钮定位、`acb93ab` 手机排队派发）。

环境：生产 hub（腾讯云 `/opt/zcode-bridge`，容器 `zcode-bridge-hub`）；Mac 桌面 4.2.0（hub 的默认上游）；Windows 桌面 4.2.0（经 hub 的第二台设备）。

## 结论

hub 已部署 0.10.0。R28 的能力在生产链路逐项可用。验收发现三处缺陷，均已由验收方修正并复测通过：

| 缺陷 | 级别 | 修正 | 复测 |
|---|---|---|---|
| 手机页「Hub 队列」浮钮盖住输入框发送键，点发送会打开队列浮层 | 阻断 | `fed7849`、`53b6c50`：浮钮与浮层按输入框上沿定位并跟随 | 手机 390×844、宽屏 1280×860 下发送键中心点命中的都是发送键 |
| 手机页登记的排队输入在派发时被桌面拒收（`ZCODE_AGENT_RUNTIME_UNAVAILABLE`），hub 判失败后移出队列，消息丢失且无提示 | 阻断 | `acb93ab`：派发改走目标 broker（重写 `envelope.clientId`、统一命令队列、命令台账） | 上一回合结束 4.4s 后派发成功，会话出现该输入并收到回复 |
| `hub/web-dist/build-info.json` 仍是 12-09 的构建信息 | 一般 | `fb73997`：按 `web/build-web.sh` 重建后提交 | 生产 `/build-info.json` 的 buildId 与提交一致 |

R28 的派发可靠性与下面列出的其余问题转入 R29（见开发会话 R29 派单）：wait 无法识别运行时异常中断、permission 类待答不可见、Goal 工具的 stale/busy/只读三处、发送回执三态、hub 上游状态与重连、排队位置与面板轮询。

## 一、静态审查与自动化测试

- 独立复跑全量 `npm test`：修正前 379/379 通过，730.7s。
- 派发修正后定向 7 个测试文件 51/51 通过；全量 379/379 通过，786.1s（并发跑了部署与页面实测）。
- 审查要点：V4 网关对 `requestedDelivery === 'queue'` 的拦截只进 hub 队列，空闲后改 `startNow` 原样发出；取消/列表按目标、角色、会话隔离；`cancelDeferred` 只在 `working + deferred` 窗口生效；direct 排队经已配对的同设备 hub，不为等待打开 direct 上游；Goal 工具走官方结构化命令与原生 CAS。

## 二、Goal MCP 工具（Windows 桌面 4.2.0）

一次性会话 `sess_4b82f897-93d5-43d3-875e-2132d9f3fac2`，每步操作后用 `zcode_goal_get` 读回：

| 操作 | 结果 |
|---|---|
| `zcode_goal_set` | accepted；读回 active，availability pause:true |
| 同会话再次 `set`（不带 replace） | `goal-exists`，附 current |
| `zcode_pause`（新读的 revision） | accepted；读回 paused，availability resume:true |
| 对已暂停的目标 `pause` | `goal-state-conflict` |
| `zcode_resume` | accepted；目标体执行 `sleep 40` 后回复 `GOAL_BODY_DONE`，随后 verified |
| `zcode_clear`（错的 targetId） | `goal-changed` |
| `zcode_clear`（对的 targetId） | accepted（原生命令）；读回 `goal: null`，会话未被停止 |

实测中发现的三个问题转 R29：流式输出期间用几秒前读到的 revision 做 `pause` 会被桌面判 stale，工具只回 `goal-not-applied`；`clear` 在桌面队列非空时被 `goal-busy` 拒绝；`goal_get` 会顺带 `ensureYolo`，且回执里 `session.workspace` 为 null。

## 三、Codex 角色的 hub 排队（生产 hub + Windows 4.2.0）

同一一次性会话。A：`send`（6 次 `sleep 10`，回合持续 75.8s）；Q1、Q2：`mode=queue`。

| 步骤 | 结果 |
|---|---|
| Q1、Q2 发送回执 | `delivery: deferred`，`queue_item.source: codex` |
| REST 列表（admin / codex / phone） | admin、codex 各见 2 项（位置 1、2）；phone 见 0 项 |
| phone 令牌取消 Q1 | 409 `role-mismatch` |
| 错会话取消 Q1 | 409 `session-mismatch` |
| 错设备取消 Q1 | 409 `operation-not-owned` |
| codex 令牌取消 Q1 | 200 `cancelled: true`；剩余项位置变为 1 |
| `zcode_wait`(Q1) | `cancelled`，97ms 返回 |
| `zcode_wait`(A) | `completed`，`SLEEP_DONE`，75.8s，turns=7 |
| `zcode_wait`(Q2) | `completed`，`Q2_DONE`，85.5s（A 结束后才派发） |
| 取消已派发的 Q2 / A | 409 `operation-not-cancellable` |
| 会话历史 | Q1 的输入行从未出现；Q2 的输入行在 A 的回复之后 |

## 四、direct 传输排队（Mac）

一次性会话 `sess_76753057-d575-48eb-9956-d6906982c53a` 先用占位任务占住 100s。`ZCODE_TRANSPORT=direct … send --mode queue` 的回执：`delivery: deferred`、本机代理句柄 `op_0c40bc1fefc254f72c20dcc7`、`hub_operation_id: op_20fc0bfd70d15a4443195fbb`，队列项 source 为 codex。新进程用代理句柄 `wait`：`completed`，`MAC_Q_DONE`，耗时 100.5s，等待落在 hub 句柄上。

## 五、手机页排队（生产 WS2 → hub → 派发）

用项目 Playwright harness（系统 Chrome 无头）打开手机私密链接，登录后进入 Mac 设备的同一会话。会话的交互行为是「引导」，官方页面在手机文本输入视口禁用「修饰键 = 反向投递」（`mobileTextInput.ts`），所以排队投递用非触屏的 1280×860 视口 + Meta 点击发送，随后把同一页切到 390×844 核对手机布局。

| 步骤 | 结果 |
|---|---|
| 运行中排队 P1、P2 | REST：admin、phone 各见 2 项（source: phone，位置 1、2）；codex 见 0 项 |
| 手机布局的队列浮层 | 按钮文案「Hub 队列 (2)」；浮层列出两项：位置、会话、附件数、正文、取消 |
| codex 令牌取消 P2 | 409 `role-mismatch` |
| 浮层取消 P1 | 浮层只剩 P2 |
| 占位任务结束后 | hub 日志 `[defer] … sent delivery=startNow`；4.4s 后会话出现 P2 输入行，再 3.2s 收到 `P2_DONE` |
| P1 | 会话历史与页面均未出现 |
| 结束后队列 | 空队列，浮层显示「当前没有 Hub 排队项。」 |

页面排队投递在修正 `acb93ab` 前的实测结果：hub 日志 `[defer] … failed reason=ZCODE_AGENT_RUNTIME_UNAVAILABLE`，该输入从队列消失，会话历史里没有，页面无任何提示。

## 六、页面构建与构建信息

- 按 `web/build-web.sh` 在 HEAD `d343047` 重建：页面产物与已提交产物逐字节一致，只有 `build-info.json` 是旧值。
- 浮钮热修后的构建：buildId `fed784901a6e-ui6ee88b61`；生产 `/build-info.json` 与容器内 `index-*.js` 的 sha256 均与仓库一致。
- 浮钮定位证据（修正前 → 修正后，`elementFromPoint` 取发送键中心点）：

| 视口 | 发送键 | 修正前浮钮 | 修正后浮钮 | 修正前命中 | 修正后命中 |
|---|---|---|---|---|---|
| 390×844 | (341,787) 28×28 | (290,793) 89×39 | (290,674) 89×39 | hub-queue-toggle | v4-composer-send |
| 1280×860 | (1216,802) 28×28 | (1180,809) 89×39 | (1180,690) 89×39 | hub-queue-toggle | 不相交 |

## 七、部署

- hub 0.9.8 → 0.10.0：preflight、rsync、deploy.sh、healthz、release-cleanup 全部通过；回滚镜像 `zcode-bridge-hub:rollback-20261210-v098`。
- 之后两次同版本重部署（页面热修、派发热修），命令：`ZCODE_ALLOW_HUB_DEPLOY=1 node bin/zcode-remote.mjs upgrade --yes --force`。
- 收尾状态：`upgrade --check` 显示 local = hub = 0.10.0，compatibility supported，deployable false。

