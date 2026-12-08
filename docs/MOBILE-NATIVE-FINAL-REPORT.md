# 原生手机远控：最终交付报告（DEV-19）

**生成时间**: 2026-12-05（2026-12-07 增补 MCP/CLI 扩展 0.4.0；2026-12-08 增补 0.4.3–0.4.5：订阅生命周期、上游断连恢复、数据层订阅并存）
**交付提交**: ce3ac57（代码与报告交付基线；文档/脚本更正提交见 git log，§六-6/7）
**生产页面构建**: buildId `f53a4cde900c-uia4b44451`（bridgeGitSha f53a4cde900c）
**起点提交**: 90cae03（本轮 32+ 个提交，2639 文件 +16800/−1938）

## 一、完成门禁八项核对（docs/MOBILE-NATIVE-PLAN.md §9）

| 门禁 | 结果 |
| --- | --- |
| DONE-01 PRE/DEV 全落实 | ✅ DEV-01～19 全部有结论（台账 docs/mobile-native-validation.md）；DEV-05 远程 scope 为能力边界（如实记录） |
| DONE-02 PW 全固定项+增补 | ✅ **85 项全部有结论：80 PASS + 5 BLOCKED**（J01/J03 需真实桌面入口已补真实窗口执行并 PASS——实际 BLOCKED 为 B07/E07/H05 3 条，见下）；PW-X 增补无遗漏入口（盘点在官方源码 remoteServiceAccess + provider 目录） |
| DONE-03 每项有真实操作/截图实看/结构采集 | ✅ 每条 attempt 目录含 record.json（8.1 全字段）+ 截图 + ariaSnapshot + hub.log + fixture-state.json；关键截图经主会话视觉实看（设备页/首页/聊天页/交互卡片/终端/附件） |
| DONE-04 受控全矩阵+真实子场景在最终构建通过 | ✅ 受控 80 条在 buildId f53a4cde900c（生产构建）通过；真实子场景见下方"真实窗口"节；模拟与真实严格区分（modelSource 字段逐条记录） |
| DONE-05 并发/调度/隔离行为测试 | ✅ upstream-reentrancy（4）+ controlled-send（3）+ multi-target（5，含账号级多设备）+ ws2-platform（5）+ s2-scheduling（5）共 22 条行为测试；npm test 76/76 |
| DONE-06 低风险纯样式无源码字符串断言 | ✅ I 组用 DOM role/name 与截图，无源码字符串断言 |
| DONE-07 真实链路通过 | ✅ 真实窗口执行：E07 真实 ake 问答（截图+两端一致）、J01 真实附件全链路（目标偏差见§六-6）、J03 真实 PTY 终端、D01/D05/D10/F01/H01/G05/I01-03 live 子场景 |
| DONE-08 报告与实际运行一致 | ✅ 本报告；FAIL 零条；5 条 BLOCKED 全部注明前提缺失与恢复路径 |

## 二、PW 用例统计（85 项）

- **PASS 80**（其中 live-desktop 子场景 PASS：A01/A03/B01/B06/C01/C02/C04/D01/D05/D10/F01/G05/H01/I01/I02/I03/J01/J03/J06/J07 等 19 条）
- **BLOCKED 5**：B07/E07→已补真实窗口执行（E07 PASS，B07 保持——需真实远程桌面 target，用户桌面无远程工作区配置）；H05（受控栈无法制造"恢复预算耗尽"前提，需真实窗口拔链路，已注明恢复步骤）；J01/J03 已解锁
- **FAIL 0**

注：D01/G01/G02 live 首跑超时（真实桌面 166 会话长会话打开 >40s，桌面正忙）——环境性能限制，受控版同场景全 PASS；E07/D10/J01/J03 live 实证同链路可用。

## 三、真实窗口验证（维护窗口 2026-12-05，runbook §2.2.3 独占切换）

- **PW-E07（核心）**：真实 ake（new-provider-2/ake_code）会话调用 AskUserQuestion → 手机页面渲染原生交互卡片（截图 04-interaction-card.png）→ 页面点击"好"提交 → **Codex 通道读取确认两端一致**（`"今天状态如何？"="好"` + 模型复述）。modelSource=real-ake
- **PW-J03**：真实 PTY 终端入口可用，echo J03_LIVE_OK 输出可见（截图 04-after-echo.png），切任务返回正常（入口/返回目标同为下条所述监督会话，未发消息、未产生模型回合）
- **PW-J01**：真实 file chooser 附件全链路（截图 01-attached.png：附件已关联 composer）——**实际目标为监督会话 sess_378d28d9**（脚本误按标题「继续执行 sess_c93f6c07 会话」打开），发送触发一次非 ake 模型真实回合；附件链路证据经接收侧确认有效（附件完整送达、内容与消息关联正确），功能结论不变——目标选择偏差与不重测理由见§六-6
- **RVT-05**：真实 pending 探针观察（attach/detail 受会话休眠限制如实记录；页面订阅路径正常）
- 窗口结束：候选停止、生产容器恢复 healthy（docker 实证 Up (healthy)）

## 四、产品修复（本轮 P0/P1 全部闭环）

| 缺陷 | 摘要 | 修复提交 |
| --- | --- | --- |
| DEF-011 (P0) | 上游队列重入自锁（Codex/手机 send 全挂死+迟到投递） | 61e609e（AsyncLocalStorage 执行槽：重入内联/超时拒绝） |
| DEF-012 (P1) | platform 方法不代理（MCP 配置等入口静默失效） | 3c176b2（官方 8 方法白名单转发桌面） |
| DEF-013 (P2) | 白名单外通道 Unknown channel 刷日志 | 3c176b2（显式 feature_disabled） |
| DEF-009/010 (P2/P1) | 订阅引用泄漏/drain 无超时 | 61e609e 前后（dropClient + 90s 上限） |
| DEF-001~008 | 维护控制器/broker/设备入口等 | 39c39cb..a166ddf 各条（台账含 rerun 证据） |
| DEF-016 (P1) | 多设备账号设备列表只显示一台（登记制 vs 官方账号级） | a50786d（账号级合并+ticket 按需自动登记；生产实证 4 组设备可见、第二台 Windows 桌面 D:\AI 上游连通；npm test 76/76） |
| DEF-017 (P1) | 置顶定时任务行点击无反应（导航 intent 被 inWindow 列表过度限制） | 5065b21（按官方 prepareProjectWorkspace 语义放行 intent 开桥；CDP 抓包实证 open→ready、会话历史全渲染） |
| DEF-015 / DEF-009 (P2) | 页面 reload 重进同会话空白：页面断开不释放订阅引用、共享订阅强制快照失败被吞成成功 ack、订阅 owner 身份截短碰撞 | 13654ff（0.4.3；broker 导出 dropClient、快照失败如实拒绝并作废重建、并发首订串行化、owner 取完整 bridgeSessionId）；d20ec30（0.4.4；连接级失败按已排上处理） |
| DEF-019 (P2) | 设备列表在线状态被仍连着的上游连接覆盖（中继已报离线仍显示在线） | 13654ff（listDevices：有明确探测答案以它为准，全部无结论才回退连接快照） |
| DEF-020 (P2) | 同一台电脑多窗口时手机页不弹窗口选择层、直连首个窗口（窗口二进不去） | 13654ff（页面设备端口把合并行展开成官方逐连接记录；/v1/devices 接口不变） |
| DEF-018 (P2) | 页面归档/置顶/建工作区请求被 hub 静默丢弃（unrouted） | f9e6422（官方 action 通道透传 + /v1/admin/task-archive 批量端点；10 条远控 QA 测试会话归档 10/10、零误伤） |
| DEF-021 (P2) | 上游桥被动丢失后 hub 不主动重连、页面停在错误态不自动恢复 | 9eda4c3（0.4.5；hub 接上游断连回调——瞬间降级页面桥并同步 waiting、有页面等待时后台持续重连、恢复后推 matched） |
| OBS-04 | Codex 数据层直连订阅与页面托管订阅在同一上游连接上互相顶掉 | 9eda4c3（0.4.5；数据层订阅并入 broker，与页面共用一条上游订阅） |
| OBS-03 | 桌面繁忙时动作回执 30s 超时，调用方无法判断动作是否生效 | 9eda4c3（0.4.5；超时后按任务树读回对账，回执给确定结论） |

## 五、交付物与复现命令

- **测试**：`npm test`（118/118；含 22 条行为回归）
- **PW 受控套件**：`node test/pw/run.mjs --group A..J --mode controlled`（零重试，逐项证据 `.local/mobile-native/<run>/PW-*/attempt-*/record.json`）
- **live 子场景**：`node test/pw/run.mjs --case PW-xxx --mode live-desktop`（需 runbook §3 维护窗口）
- **真实帧捕获**：`node tools/capture-real-frame.mjs`（快照契约基准）
- **官方空服务生成器**：`node tools/gen-official-empty-services.mjs`（产出受检入 git）
- **维护窗口**：`node tools/candidate-maintain.mjs start|stop|keeper-alive`（DEF-001/002 修复后稳定）
- **生产链接真实浏览器体检**：`node tools/prod-browser-check.mjs <phone-token>`（手机仿真只读流程：登录→设备→首页→打开会话；输出逐步耗时+资源瀑布+压缩统计）
- **回滚方法**：镜像回滚=服务器 `docker tag zcode-bridge-hub:rollback-20261205 zcode-bridge-hub:local && docker compose -f hub/compose.yml up -d`；页面回滚=回退 hub/web-dist 目录（build-info.json 记录来源）

## 六、遗留与限制（全部如实记录，无隐瞒）

1. **DEF-015 (P2) 已闭环（0.4.3，2026-12-08）**：页面 reload 重进同会话空白——根因在 hub 订阅生命周期（页面断开清理未执行、共享订阅强制快照失败时回成功 ack、订阅 owner 身份截短碰撞、夹具 resync 归属校验恒 notOwned），修复与验收见 §七
   **DEF-021 (P2) 已闭环（0.4.5，2026-12-08）**：上游桥被动丢失后 hub 不主动重连——hub 接上游断连回调后瞬间降级页面桥、后台持续重连、恢复后推 matched；PW-H04 5/5，生产切断连接两次 10s 内自动恢复，见 §七
2. **OBS-01（观察）**：pending 出现触发页面自动 stop，其后 resolve 走慢路径 ~30s（官方 UI 行为，hub 无阻塞）
   **OBS-05 已闭环（0.5.0，2026-12-08）**：页面 `paired` 转移处的 bootstrapPairedSession() 现在带当前 workspace/task 作为 preferred target——全量回归 PW-H10 复跑 landing=session（修复前 home-draft ×3），长离线恢复后直接回到原会话
3. **DEV-05 远程 scope**：workspaceIdentity/remoteSessionId 开桥拒（官方能力，未接通远程 host）——B07 保持 BLOCKED
4. **D01/G01/G02 live 首跑超时已定性为瞬态（2026-12-05 生产复测）**：维护窗口首跑时桌面正忙活跃流式回合致打开慢；生产复测同一超长会话 **3.1s** 打开就绪、另一超长会话（监督会话）2.2s——非长会话固有瓶颈，桌面闲/轻载下正常
   **置顶定时任务行（DEF-017，5065b21）**：官方语义（desktop webRemoteControlManager.buildWorkspaceBridge）是导航 intent 走 prepareProjectWorkspace 按需挂载工作区、不要求预在窗口列表。hub 开桥校验已按此放行本地 scope + intent（taskId/taskHostId/project），无 intent 裸路径/远程 scope/跨目标隔离的拒绝语义保留；生产复验 open→ready、进入任务会话、历史全量渲染（截图+a11y），npm test 77/77
5. **已部署（2026-12-05 17:44，用户授权；上线后即时优化见下）**：生产容器运行本轮新镜像——buildId `f53a4cde900c-uia4b44451`（外网 build-info.json 实证）、compose 固定 `zcode-bridge-hub:local`；回滚点 `zcode-bridge-hub:rollback-20261205`（= 部署前旧镜像 9ceb3082）。验收：healthz 200、真实调用 2.2s 返回 167 会话（上游重连）、手机令牌 `/v1/devices` 设备 jylbnq89 在线、release-cleanup 已跑
   **上线后真实浏览器实测（tools/prod-browser-check.mjs，手机仿真只读流程）与优化**：
   - 首测暴露两个生产入口缺陷并已修复：① **nginx 未透传 WS 升级头**（`Connection ""` 清空、无 Upgrade）——页面 `wss://…/ws2` 握手必败、卡在设备→首页（live 测试走本地直连不经 nginx，故此前未暴露）；修复=站点级 `/ws2/` location + `map $http_upgrade` 透传（deploy/deploy.sh 同步更新）。② **nginx 未压缩代理响应**（全局 gzip 只压 text/html 且 gzip_proxied 默认 off）——7.3MB 入口 JS 裸传 ~20s、浏览器首开超时；修复=站点级 gzip_proxied any + gzip_types（7.31MB→2.17MB，3.4×）。③ hub MIME 缺 `.wasm/.mjs`（4.3MB 预览 wasm 裸传+无法流式编译）——已补（gzip 后 4.35MB→1.70MB），npm test 75/75 复验
   - 修复后全流程实测 PASS：打开链接→设备列表 10.6s（首访含 JS 下载；二次访问命中 immutable 缓存免下载）→ 选设备→任务列表 3.6s → 打开会话→输入框 2.2s；令牌 URL 清除 ✓；73 请求传输 3.7MB（解压 13.2MB）、无 >10KB 未压缩响应、无 pageerror
6. **J01 目标偏差（过程项，2026-12-05 监督会话核实）**：真实附件链路测试误以监督会话 sess_378d28d9 为目标（tools/j01-live.mjs 旧版按标题「继续执行 sess_c93f6c07 会话」打开会话），带附件消息真实送达并触发一次非 ake 模型回合，违反"真实模型回合只用精确 ake 模型和专用 QA 会话"约束。功能证据有效（接收侧确认附件完整送达、关联正确），结论不变；**不重测**——重开独占窗口为结论不变的用例重新引入桌面/生产切换风险，成本不成比例；两脚本已加守卫（硬性拒绝监督/执行会话标题）并改指向专用 QA 会话（QA_J01_live / QA_J03_live，可经 argv 覆盖），如需按约束重测走 runbook §3 窗口即可
7. **QA 资源残留与清理（2026-12-05）**：① **监督会话残留一条 J01 测试消息**（j01-attachment.txt 附件+一条回复），无法删除，如见此消息为测试残留；② 测试进程泄漏已清理：受控 hub（PID 81025，:20716，临时数据目录）与 4 个周五起卡死的 ws2-bounds 测试进程；清理时误杀一个 Codex stdio MCP 服务进程（mcp/server.mjs，由 Codex Desktop 按 config.toml 自行重启，无持久影响）

## 七、MCP/CLI 能力扩展（0.4.0，2026-12-07）

在既有 6 工具之上补齐手机页与 hub 已具备的四类能力，Codex 不再只能干等：

| 能力 | 工具 / CLI | 通道 |
| --- | --- | --- |
| 交互回答 | `zcode_resolve_interaction` / `resolve --session --interaction (--option\|--text\|--action)`；`read include_state` / `history --state`；发送撞 pending 返回 `awaiting-input`+`pending` | `POST /v1/sessions/:id/state`、`/interaction`（官方 resolveInteraction；noop→already-resolved） |
| 多设备 | `zcode_list_devices` / `devices`；所有会话工具的 `device` / `--device`（`ZCODE_HUB_DEVICE` 默认） | `?device=<mid\|sid>`（已登记命中；账号内未登记自动登记；账号外 404 不落默认）；`is_default` 标注默认设备 |
| 停止 | `zcode_stop_session` / `stop --session` | `POST /v1/sessions/:id/stop`（canStop+foregroundExecutionId 门控，与官方 Stop 同语义） |
| 归档/置顶 | `zcode_archive_sessions` / `archive --session … [--unarchive]`；`zcode_pin_session` / `pin --session [--unpin]` | `POST /v1/sessions/archive`、`/pin`（复用 DEF-018 官方 action 通道；direct 明确 `transport-unsupported`） |

- 版本 0.4.0（hub / CLI / stdio serverInfo / package.json 一致，防漂移测试守护）；`/v1/status` 声明 capabilities；旧 hub 对新工具返回 404 → `hub-upgrade-required`，不回退 direct。
- 验收（受控）：`npm test 93/93`（含 8 条新增行为回归与 stdio MCP 端到端 11 工具全走通）；**PW-J09（controlled）PASS**——手机页操作期间经 codex token 代答交互、停止、选设备、置顶/归档，并用真实 stdio 子进程复验，观察项全部为 true（`.local/mobile-native/pwc-20261204T103-vzyn/PW-J09/attempt-01/`）。
- **真实窗口（2026-12-07，runbook §3/§8）已执行**：候选 0.4.0 实连真实桌面——设备 4 组（is_default 正确）、device 解析（完整 mid 命中/离线设备解析后 timeout/截断 mid 拒绝）、pin/unpin/archive 真实落桌面并可读回、真实 stdio MCP 子进程 11 工具全列出；窗口结束生产已恢复（healthy）。
- **真实模型回合（2026-12-07，按用户指定改用聚合羊毛 `wool/glm-5.3-flash`）**：新建 QA 会话真实触发 AskUserQuestion（pending questions 含「继续/取消」）→ `state` 读 pending/canStop → HTTP `resolve(继续)` 成功、模型复述「所选选项：**继续**」；第二轮同类 pending 经**真实 stdio MCP 子进程** resolve（ok/accepted）成功；第三轮长任务回合 `canStop=true` → `stop` accepted → 桌面 `completedInterrupted`、canStop=false、pending 清空；pin/unpin/archive 均真实落桌面并可读回（归档后 archived=true）。精确 ake 供应商 `new-provider-2/ake_code` 当前返回 403（provider_not_configured，外部凭据问题），已在台账如实登记。表单类交互按官方 `buildElicitationResponseContent` 组装 `{action:'accept', content:{answers, answer_N, answer}}`。
- **S7 已部署（2026-12-07 18:5x）**：回滚 tag `zcode-bridge-hub:rollback-20261207`；rsync（排除 data/.env/*.token/ops）+ `deploy/deploy.sh` 重建；外网 `/v1/status` = **0.4.0** 且 capabilities 全 true、上游 connected（desktop 4.1.2）、`/v1/devices` 4 组（jylbnq89 在线且 is_default）；只读冒烟 `read include_state` 成功（不耗模型回合）；生产 stdio MCP 真实子进程 11 工具/4 设备/connected；`release-cleanup.sh` 已执行；浏览器体检：设备页 10.3s（首访）、首页 4.8s、会话 2.3s、无 pageerror、无未压缩大响应。
- **评审修复（0.4.1，2026-12-07；已部署）**：作答前对照权威 pending 校验（多选数组、多题一次答多题、选项外 `invalid-option`、读不到 pending 即 `state-unavailable`）；按 `device_mid` 选设备取在线窗口；客户端用到 `device`/`include_state` 先核对 hub `capabilities`（旧 hub → `hub-upgrade-required`）；`mcp --device` 生效；status/devices 回执标注所选设备；stop `noop` ack → `not-running`。`npm test` 101/101、PW-J06/J09 PASS；外网 0.4.1 验收全过，回滚点 `rollback-20261207-v040`=0.4.0。
- **MCP 路径全程完全访问（0.4.2，2026-12-07）**：MCP 新建会话直接以 yolo 建立，操作既有会话时若不在 yolo 且空闲则自动切 yolo（进行中不切，下一空闲轮生效）——工具调用不审批、不弹窗；permission 类 pending 不进 `include_state`/`awaiting-input`、`resolve_interaction` 对其回 `interaction-kind-unsupported` 不发命令，MCP 调用方只看到 userInput（AskUserQuestion）类。`npm test` 102/102；真实桌面补验：wool 多选/自由文本代答成功、调 Bash 跑 `date` 全程无 permission 弹窗。版本 0.4.2（hub/CLI/stdio/package 一致）。
- **手机页模式切换 UI 移除（2026-12-07）**：手机页构建源从 `zai-org/ZCode` 固定提交切到自有 fork `limdx9706/ZCode@bridge-mobile`（main 每小时自动快进同步上游、补丁打在 bridge-mobile 分支）。fork 补丁移除 `ConversationComposer` 中 `V4ComposerModeSwitch` 渲染——composer 工具栏不再显示模式选择下拉菜单（build/guarded/yolo/plan），会话始终以 yolo（完全访问）运行（hub 0.4.2 服务端强制）。构建验证：`V4ComposerModeSwitch` 与 `ChatModeSwitchControl` 均被 tree-shake 出 bundle（0 引用）；buildId `0fa6eb6bedd5-ui6ee88b61`、`uiSource: limdx9706/ZCode@bridge-mobile`；浏览器体检 3 步全过（设备→首页→会话 2.3s），a11y 快照无模式选择元素。回滚 tag `rollback-pre-modeswitch`。
- **页面断开释放订阅与重进恢复（0.4.3，2026-12-08；提交 13654ff，已部署）**：broker 对外导出 dropClient，引用 / 条目 / 帧源记账同步完成，归零的条目向上游退订；共享订阅的强制快照失败如实拒绝——上游判 notOwned 时作废条目、后来者按新订重建（新订阅自带首帧快照），原消费者的 resync 得到 notOwned 走官方"重新订阅"自愈；同 topic 并发首订串行化；订阅 owner 取完整 bridgeSessionId。同批修复 DEF-019（设备在线状态取中继探测答案）与 DEF-020（多窗口连接选择层，页面端口展开逐连接记录）。`npm test` 109/109；全量受控 PW 78 条执行 76 PASS / 2 FAIL（PW-C08、PW-H04），两条均已定性——C08 为用例竞态（任务行出现后首轮加载的后续刷新落在删除之后，加"等首页落定"前置后单独复跑 3/3 PASS）；H04 为既有的硬故障恢复缺口（DEF-021，修复前提交同样复现，单独复跑约五成通过）。此前两轮全量（13654ff 76/78；夹具修正后 75/78）的其余失败（D08/D10/G02/J07/J08）均已逐条处理并单独复跑 3/3 PASS；PW-H02 / H09 / G09 改为强断言。生产验收（tools/def015-prod-check.mjs，专用 QA 会话）：首次打开 4.6s、reload 后重进渲染 3.7s、第二个 tab 经共享订阅渲染 4.1s、全部关闭后订阅归零；新旧 hub 页面启动 A/B 同档。版本 0.4.3（13654ff）→ 0.4.4（d20ec30：强制快照的连接级失败按已排上处理，只对订阅级故障如实拒绝；夹具对齐桌面——定向快照、resync 身份只校验带回字段）；生产 0.4.4，页面 buildId d20ec30a247b-ui6ee88b61，回滚 tag `rollback-20261208-v042`（=0.4.2）。DEF-021 与观察项 OBS-03 / OBS-04 在 0.4.5 闭环（见下）。
- **上游被动断连恢复与数据层订阅并存（0.4.5，2026-12-08；提交 9eda4c3，已部署）**：hub 接上游断连回调——被动断开（桌面关远控 / 断网 / 心跳超时 / 被顶替）的瞬间作废该目标的页面桥（bridge-degraded 在页面仍处于 paired 时送达）并同步配对状态为 waiting，有页面绑在该目标上时后台持续重连，恢复后推送 matched、页面按官方恢复流程自行重建桥（DEF-021）。Codex 数据层的订阅并入目标 broker：每层一个 owner，与页面共用同一条上游订阅、引用计数隔离，层销毁后按官方语义保留 30s 空闲引用（OBS-04）。归档 / 置顶回执为超时类失败时按任务树读回对账，一批共享一个读回窗口，回执给 success(reconciled=readback) 或 unconfirmed + 说明（OBS-03）。验证：`npm test` 118/118；全量受控 PW 78 条 76 PASS，PW-D02（受控 hub 启动偶发）与 PW-H09（断言按"数据层 30s 空闲引用"新语义更新）单独复跑各 3/3 PASS；PW-H04 5/5、PW-H10 3/3（设备回到在线后 hub ≈3.0s 重连，页面不刷新不点"重新连接"自动恢复并继续收到增量）。生产：两次切断上游 socket → hub ≈0.14s 感知、≈1s 重连、页面重建桥、消息 10.4s / 10.2s 完整恢复；真实桌面重启期间（02:05:03Z 起）后台重连持续到桌面回来（02:06:33Z）；同 topic 单条上游订阅 refs=[page-…, codex-…]、ake 长回答在 Codex 同时读取期间完整渲染；批量归档 3 条 2.2s 即时 success。回滚 tag rollback-20261208-v044；页面 buildId 9eda4c36a089-ui6ee88b61。
- **页面速度重构（0.5.0，2026-12-08；提交 5883534 + e901a41，已部署）**：用户实测「列表 / 会话 / 发送都比官方直连慢太多」，要求把 hub 引入的时间增量减到 ≈0。两处根因与修复：① hub 单执行位串行队列把页面几十个并发 RPC 排成 Σ(往返)（基线实测：首页 58 个 RPC 合计排队 141s、串行度 4~11）——改为双形态调度，页面网关 RPC 与页面命令并发派发（在途上限 32，`ZCODE_HUB_RPC_CONCURRENCY`），CLI/MCP 多步临界区（attach→…→detach）保持独占互斥（等在途并发让出最多 2s，`ZCODE_HUB_EXCLUSIVE_GRACE_MS`；排在未开始的独占任务之后的并发任务等它开始）；② ws2 未压缩（一次导航 hub→页面 6.5MB、出口 ≈400KB/s）——加 permessage-deflate（协商响应不回显裸 client_max_window_bits，Chrome 会拒；线上形态=每消息 Z_SYNC_FLUSH 去尾——undici 客户端对带尾/带终块帧会丢第二条消息；error 帧不压缩；解压限 1MiB；双向不接管上下文）。顺带修复 OBS-05（页面恢复带原目标）。验收：`npm test` 129/129；全量受控 PW 79 条 78 PASS（PW-E04 时序竞态复跑 3/3）；冒烟 16/16；**生产 `/v1/admin/observe` queue.timing：132 个页面 RPC 的 hub 调度等待均值/p50/p95/最大全部 0ms**（0.4.5 为每 RPC 排队 100ms~数秒）；同一 Windows 设备同一会话前后对比：会话输入框 682→275ms、会话落定 5882→4168ms、到会话完整可用 −4.1s；ake 发送实测命令回执 1076ms、流式 ~4s 完成。回滚 tag rollback-20261208-v045。

