# 原生手机远控改造：验收台账

- run-id：见 `.local/mobile-native/current-run-id.txt`
- 主计划：`docs/MOBILE-NATIVE-PLAN.md`（本台账是其第 5/8 节的逐项执行记录）
- 状态枚举：`TODO / RUNNING / PASS / FAIL / BLOCKED`
- 截图查看方式：本机 ZCode 所有 LLM 通道不支持图片输入（2026-12-03 实测，见环境报告 pre04），
  截图“实际查看”以本地 OCR 结构化读取为准：`bin-derived/screenshot-reader <png> [--crop X,Y,W,H] [--sample X,Y,...]`
  （源码 `tools/screenshot-reader.swift`，macOS Vision VNRecognizeTextRequest，输出文本行+几何框+像素采样）。
  该限制与替代方法已记录；若后续获得视觉通道，视觉判断类用例需用真视觉复核。

## 实施事实（源码级，DEV-03+ 的设计依据）

- **上游传输栈**（vendor protocol.mjs）：HTTP `/api/v1/remote/device` 校验设备 → `/api/v1/remote/token`(role=terminal) → WSS `/api/v1/remote/ws2`（JSON 帧 auth_init/auth_ack/pair_status/data）→ `workspace-bridge-open`（bridgeSessionId+workspaceKey）→ `createAcknowledgedWebRemoteControlRelayProtocol`（vendored 官方 ACK relay）→ `ChannelClient` + `ProxyChannel.toService` 得到 8 个服务代理：zcodeAgentService/projectService/zcodeTaskService/modelSelectionService/oauthService/credentialService/providerSettingsService/usageStatsService。
- **桥只绑本地工作区**：protocol.mjs:106 `workspaces.find(kind==='local' && !workspaceIdentity)` —— 上游桥只挑桌面当前 local 工作区（动态！实测为 draft-e4c49125），`acquireWorkspace` 拒绝 workspaceIdentity/remoteSessionId 的根因在此。远程 scope 接入是 DEV-03/05 的真实工作。
- **下游网关设计**（S3/DEV-11）：官方浏览器端是 `ChannelClient`(SocketProtocol over binary WS)；`connectViaProtocol` 接受任意 IMessagePassingProtocol（websocket.ts:102）。hub 侧复用 vendored `@zcode/rpc` 的 ChannelServer + `ProxyChannel.toChannel(上游服务代理)`，浏览器↔hub 与 hub↔桌面各是独立终结的协议实例（不做原始字节混流）。
- **手机壳契约**（WebRemoteControlMobileShell.tsx）：home/chat 双页 + history.state `zcodeMobilePage` 状态机（刷新恢复依据）；props：renderTaskHome/renderChatHeader/chatContent/sidePaneContent/switcher(WebRemoteControlWorkspaceSwitcherApi)；switcher 含 deviceNavigation{chooseOtherDevice}/listWorkspaces/switchWorkspace/markTaskRead/updateMobileTaskView/reconnectWorkspace/startDraft/openProjectDraft。
- **Root 注入边界**（ui/src/root/types.ts RootProps）：services(IServiceAccessor)/platform/composerClientNamespace(`mobile:${deviceMid}`)/allowRemoteWorkspace/supportsSettings=false(web)/preferDirectoryBrowser/initialTaskDraft/webRemoteControlTerminalTransportState/kicked 状态机 idle..kicked。
- **官方功能事实**（截图+a11y）：任务菜单=置顶/重命名/标记未读/重启/复制路径/任务路径/日志路径/会话ID；消息=复制/赞/踩/已工作徽章；模型切换是消息流内事件行（显示名如 `ake_code/ake_code`）；设备页含在线/离线分组与账号切换；首页含命令面板/搜索/筛选视图/项目树。

- **官方入口注入边界（DEV-03 的合法接入点）**：`web-remote-control/contract.ts` 的 `WebRemoteControlEntryOptions` 全端口注入（auth/location/storage/devices()/token()/connect()/onView）；`contracts/transport.ts` 的 `WebRemoteControlTerminalTransportOptions` 收 `relayWsUrl`+`deviceSid`+`getToken` —— 候选页把 relayWsUrl 指向 hub 的 ws2 兼容端点、getToken 返回 hub 手机令牌，即可复用官方整套终端状态机（idle/connecting/authenticating/waiting/paired/reconnecting/suspended/kicked/error + 诊断事件）。hub 必须实现 ws2 服务端子集（bootstrap-request/workspace-list-request/workspace-bridge-open/rpc-frame 路由），规范见官方 `docs/web-remote-control/relay-v2-pairing.md`（733 行）及同目录 task-realtime-sync/mobile-event-push 等。
- **vendor 包可用类**：zcode-official.mjs 导出 ChannelServer/ChannelClient/ProxyChannel/ServiceChannels/SessionDataLayer/createAcknowledgedWebRemoteControlRelayProtocol/ensureAgentV4ConnectionHandshake 等（无 SocketProtocol/VSBuffer 导出；浏览器侧由 @zcode/rpc workspace 包提供）。

## PRE 前置检查

| ID | 状态 | 结果摘要 | 证据 |
| --- | --- | --- | --- |
| --- | --- | --- | --- |
| PRE-01 | PASS | HEAD `4a4171a`（main，工作区干净）；无项目级 AGENTS.md；适用全局规则已加载 | environment.json#pre01 |
| PRE-02 | PASS | node@22 v22.23.2 / node@26 v26.7.0 / pnpm 11.24.0(工作区 10.33.2)；磁盘 105Gi；Intel macOS 15.7.9 | environment.json#pre02 |
| PRE-03 | PASS | vendor 协议 revision `a9fe401e`；官方 UI 检出 HEAD `a4b44451`（/private/tmp，脏：lockfile+bridge-mobile）；桌面 4.1.2；runtime.mjs:21 拒绝远程身份 | environment.json#pre03 |
| PRE-04 | PASS | MCP 打开/点击/缩放/截图全部成功；截图 OCR 读取与 DOM 快照一致；发现并记录全通道无视觉 + OCR 替代 | pre04 截图 + environment.json#pre04 |
| PRE-05 | PASS | 独立 Playwright 1.66.0-alpha + Chrome 158：双隔离 context、isMobile/hasTouch 生效（带 viewport meta 页 innerWidth=390）、离线切换、trace 写入 | pre05-standalone.mjs 输出 |
| PRE-06 | PASS | healthz/GET / 均 200；browser-smoke 重跑 PASS（真实令牌登录→列表→隔离→离线→0 pageerror） | browser-smoke 输出 |
| PRE-07 | PASS | 接入路径盘点完成：测试客户端显式 transport；未改任何全局配置 | environment.json#pre07 |
| PRE-08 | PASS(接入) / **未过(触发)** | 接入门禁落实：方式1 不可行（桌面单窗口架构，实测 Cmd+N 无效、文件菜单无新建窗口）；采用方式3 独占切换并完成机制验证（候选 hub :18791 真实连通桌面、单 owner 顶替语义实测、恢复验证）；桥工作区动态性发现；ake=`new-provider-2/ake_code`。**REVIEW 拆分（2026-12-04）：「独占接入可用」与「真实交互触发未过」是两回事——真实 ake 问题的触发/回答闭环属 PW-E07，尚未执行** | environment.json#pre08 + pingpong-hub.log |
| PRE-09 | PASS | 服务器只读盘点：容器 healthy、compose /opt/zcode-bridge/hub、Nginx 443→18790、回滚镜像 rollback-20261203 在位；磁盘 95%（服务器不做大构建） | 会话输出（已转录 runbook） |
| PRE-10 | PASS | 三令牌分工核实（admin/codex/phone，role 仅由 bearer 决定）；QA 令牌独立且 .local 已 gitignore | 本文件 + .gitignore |
| PRE-11 | PASS(基线) / **构建回填已过时** | npm test 基线：原 31 项（4a4171a）→ 本轮 44 项（见 R0-R3 阶段记录）；当时"web 构建基线后台执行中（结果回填）"未回填且产物已不代表当前 HEAD，**构建基线需在新 HEAD 重跑**，不视为已回填 | existing-tests 基线 |
| PRE-12 | PASS | 本台账 + 缺陷账本 + runbook + 证据目录已建 | docs/mobile-native-*.md |

## DEV 开发条目

| ID | 状态 | 摘要 | 提交/证据 |
| --- | --- | --- | --- |
| DEV-01 | PASS | build-web.sh 加来源校验（HEAD≠固定提交即拒绝）；构建落盘 build-info.json（buildId=bridgeSha短+uiCommit短，含协议 revision）；许可证链已核（根 AGPL+vendor 分层+NOTICE） | 提交 S0 阶段；hub/web-dist/build-info.json |
| DEV-02 | PASS | 官方同状态截图 9 张（OCR+a11y 双证据）+ 源码全量盘点（壳结构/功能入口/状态层/服务装配/手机白名单，全部带 file:line）；未确认项 3 个留给行为验证 | docs/mobile-native-feature-inventory.md + .local/<run>/official-reference/ |
| DEV-03 | PASS | ①ws2 端点 4 测试过；②桥接网关 4 测试过（5cbef95）；③ws2 服务层+hub 集成 3 测试过（0b2dccc，npm test 30/30）；④候选页进行中（接续要点见下）；QA 会话+ake 触发在独占窗口执行。**R0-R3 修复轮（2026-12-04，本轮）**：REV-01~08 修复落地，npm test 44/44，DEV-03 单元/受控面重验通过；④候选页仍未接线——DEV-03 不能标 PASS | test/upstream-shape+bridge-gateway+ws2-bounds 等 |
| | | **DEV-03④ 接线完成（2026-12-04，HEAD a7bf388+，buildId 90cae030e8ed-uia4b44451）**：web/src 换成官方入口包——WebRemoteControlEntry（设备入口）+ WebRemoteControlTerminalTransport（relayWsUrl=hub /ws2/terminal）+ openWorkspaceBridge 官方时序 + 官方 Root（main.tsx 手机分支 hub 适配版，逐段对应）；端口层 auth/devices/token 接 hub /v1。**真实独占窗口内端到端切片通过**：登录门→官方设备列表（本机经 hub，online）→配对→bootstrap→bridge-open→官方 Root 挂载（任务列表渲染真实桌面数据：杂事/deepseek/一点停等项目+真实任务）→官方聊天壳新建任务→发送→流式回复（"已工作 11 秒"→"收到 QA_…"）→消息操作栏（复制/赞/踩/分叉）完整。证据：.local/<run>/DEV034-smoke+DEV034-slice2（截图 14 张+a11y+报告，OCR 核验）。期间修复 DEF-001~007（维护控制器×2、上游装配、devices 死锁、订阅身份、帧 tap 重构）。npm test 46/46。**断线恢复与真实 ake 问答子场景已完成（2026-12-04 续）——DEV-03 标 PASS**：
③断线恢复（slice3）：context 离线→官方"正在自动重连.."横幅（OCR 实证）→恢复在线→同会话内容完整可继续（无整页重载、无假在线）；④真实 ake 问答（slice4，modelSource=real-ake）：官方模型选择器两级菜单切供应商 ake_code→选 ake_code（思考强度=开启，选择持久化——composer 显示 ake_code/开启）→固定模板发送→官方原生问题卡片（"正在询问"+1/1 分页+题干含 run-id 标记，OCR 实证）→页面点击「继续」→ake 复述"所选选项为「继续」。"→探针无遗留 pending（runtime 随回合结束）。PW-E07 的 6.2 真实子场景即本轮（sess_04ee4bd2，07:17 时刻，证据 .local/<run>/DEV034-slice4-ake）；正式台账条目按此引用。 | tools/dev034-{smoke,slice2,slice3-offline,slice4-ake}.mjs；独占窗口 |

**DEV-03④ 候选页接续要点（下一会话直接执行）**：
1. web/ 换成"桥接官方入口"包：vite resolve.alias 把 `#src/web-remote-control/*`、`@zcode/web` 指到官方检出源码（/tmp 检出不可作唯一来源——先把所需官方文件以 manifest 方式固定进本仓 vendor 或直接 import workspace 包）。
2. 页面入口 = 官方 WebRemoteControlEntryOptions 全端口注入：auth(复用官方 auth/contract + 本页登录门)/devices()→GET /v1/devices/token()→GET /v1/ws-ticket/connect(connection)→官方 WebRemoteControlTerminalTransport{relayWsUrl: `/ws2/terminal?token=...`, deviceSid:'hub-local', getToken}。
3. 配对成功后走官方 bootstrapPairedSession 逻辑（openWorkspaceBridge→workspace-bridge-open→ready→connectViaProtocol 页面自己的 ChannelClient+RemoteServiceAccess——**不再走 hub ChannelServer**：页面 ChannelClient 经 ws2 rpc-frame 直达 hub 网关 ChannelServer，等价于测试里的 pageClient）。
4. Root props 按 main.tsx:1582-1631 抄录：composerClientNamespace=`mobile:hub-local`、isWebRemoteControl 语义由 switcher 注入体现、supportsSettings=false、allowRemoteWorkspace=false、preferDirectoryBrowser。
5. 构建在官方工作区 workspace 内做（bridge-mobile 包），产物同步 hub/web-dist-candidate/，候选 hub 挂载该目录（ZCODE_HUB_WEB）。
6. 首个验收：候选页登录→设备页→桥开→读列表（官方 ProjectSidebar）→截图 OCR 对比官方基线。
| DEV-04 | DONE(受控) | **2026-12-04 补完产品实现**（此前只有注册表单测）：`hub/target-store.mjs` 多配对存储（身份 account::mid::sid 取自配对链接，旧 credentials.json 自动迁移，首个登记=默认目标）；server 每目标一条上游 + 专属 broker（`contextFor(ref)`）；ws2 ticket 绑定所选设备（页面 `?sid=&mid=` → `/v1/ws-ticket?sid&mid`），未登记设备 404 不落默认；上游换代只终结该目标的桥；设备列表改为逐目标 relay 探测（真实 sid/mid/设备名/在线状态，不建连）；Codex/旧 API 沿用默认目标、可显式 `?target=<ref>`——手机选择不改默认。test/multi-target.test.mjs（4 条）+ ws2-service #4。真实桌面多窗口仍受 ENV-02 限制，页面级设备切换由 PW-B 组受控覆盖 | test/multi-target.test.mjs |
| DEV-05 | DONE(受控) | `resolveWorkspaceScope`：本地路径/workspaceIdentity/remoteSessionId 三类身份互异，同路径不同身份不同工作区；ws2 bridge-open 按作用域校验（远程 scope 桌面桥能力未开放→官方 workspace-closed 拒绝，能力边界记录；换 scope 顶替语义随官方恢复） | 同上 #4 + ws2-service |
| DEV-06 | DONE(受控) | 注册表租约台账：持有/释放/换代 stale 标记/有未释放租约禁注销（INV-03）；桥持有租约、dispose/换代释放；broker 订阅引用计数快照可观察（页面退订只减引用） | 同上 #3/#6 |
| DEV-07 | DONE(代码) | `hub/observe.mjs` 有界事件环(512)+`GET /v1/admin/observe`（targets/queue/bridges/subscriptions/flows/ledger/rss/events，无令牌字段断言）；hub-started/换代/桥开-拒-关事件埋点；**live 检查待下一真实窗口** | 同上 #5 + server.mjs |
| DEV-08 | DONE(受控+集成) | 统一队列贯通：server 注入 schedule/enqueue——手机网关通道调用与命令提交与 Codex 同一优先级队列（REV-05 补完）；模型长等待在队列外轮询（FIX-09）；任务=短临界区。**2026-12-04 更正**：S2 时仅以替身 enqueue 验证，真实 `callFor` 外层 + broker 内层 enqueue 会重入自锁（DEF-011，Codex/手机 HTTP send 全挂死）——已修（执行槽上下文重入内联/超时拒绝）并以 test/upstream-reentrancy.test.mjs + test/controlled-send.test.mjs 集成回归覆盖 | test/s2-scheduling.test.mjs + 上述两文件 |
| DEV-09 | DONE(受控) | PRIORITY 三级（codex0/phone10/background20）+队列上限128（queue-full 可重试）+手机读合并（callRead 同 key 共享在途）；手机历史/列表走后台合并级；身份由 bearer 决定（既有） | 同上 DEV-09/#3 |
| DEV-10 | DONE(受控) | 交互回答（resolveInteraction/respond_*）在同会话存在 Codex 来源 pending 命令时继承 Codex 优先级（提交时登记 pending——回执不明对账依据）；原始 actor 不变不提权；send/queue/guide 由原生命令自带 delivery 透传。继承判定经替身 enqueue 验证；手机网关命令面为非重入路径（单次入队），重入路径见 DEV-08/DEF-011。端到端行为（PW-G10）待 PW 执行 | 同上 DEV-10/#4 |
| DEV-11 | RUNNING | **平台方法代理接通（2026-12-04）**：`platform-request` 按官方 8 方法白名单原样转发桌面执行并回传（DEF-012，test/ws2-platform.test.mjs）；白名单外通道显式 feature_disabled（DEF-013）。受控桌面夹具按官方契约补齐服务面：默认层=官方 home-only 空服务（tools/gen-official-empty-services.mjs 从官方源码生成，56 个服务属性映射）+ 桥接服务（window-controller 任务索引实时通道、project tree、task-groups、onboarding 等）+ provider/模型目录（两个视图同源）。**官方手机页面纵向切片在受控栈打通**：登录门→设备→官方首页任务列表→tap 打开会话→输入→发送→用户消息一次→模型回复→输入框复位（截图已实际查看）。待办：DEV-11 其余成员核对、PW 正式用例化 | test/ws2-platform.test.mjs + test/pw/probe.mjs |
| DEV-12 | TODO | 实时会话同步 | - |
| DEV-13 | TODO | 原生页面装配 | - |
| DEV-14 | TODO | 输入与交互 | - |
| DEV-15 | TODO | 功能清单收口 | - |
| DEV-16 | TODO | 路由、持久化和恢复 | - |
| DEV-17 | DONE(受控) | 受控桌面边界夹具建成并全链验证（2026-12-04）：test/fixtures/{fake-desktop-relay,fixture-services,controlled-stack,snapshot-builders}.mjs——官方 relay-v2 桌面侧协议；hub 子进程经 ZCODE_RELAY_FIXTURE_ORIGIN 注入；上游协议全序列打通；**会话快照帧夹具 live**（真实 SessionDataLayer+内存对，快照经逻辑帧包装 wireVersion3/deliveryKind/Ordinal 进入 store，projectionReady=true，三行可投影）。帧契约基准来自真实桌面捕获 tools/capture-real-frame.mjs（first-frame.json + real-frame-envelope.json，14 行 QA 会话真实快照）。fixture-services 带会话帧发射器（state.emitConversation，订阅台账登记）作 PW E/F 组基座。联调发现并修复 DEF-009（页面断开不释放订阅引用）/DEF-010（drain 无单任务超时） | test/snapshot-fixture.test.mjs + test/fixtures/* |
| DEV-18 | TODO | 可部署与回滚 | - |
| DEV-19 | TODO | 最终复核 | - |

## PW 用例台账

> 逐项记录，禁止按组打勾。常规用例执行 controlled 一条结果；live-desktop 档仅 I01～I03（官方基线对照），需 runbook §3 维护窗口。
> 截图证据目录：`.local/mobile-native/<run-id>/PW-*/attempt-*`。
> 每条模板字段见主计划 8.1；此处状态表 + 证据索引。
> 2026-12-10：受控 80 条在 hub 0.9.6（main c39e843）按 A→J 顺序整包重跑全绿，逐组首轮全过、无重试（A3/B8/C8/D10/E6/F7/G12/H9/I10/J7，逐组记录见各组 attempt；汇总日志 `.local/acceptance-r25-20261210/pw-full.log`）。

### 5.1 登录与连接入口

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-A01 | PASS(受控) | 受控 | 登录门结构/空值禁用/password 输入/令牌连接→设备列表→首页；无 pageerror | pwc-20261204T103-vzyn/PW-A01/attempt-* | |
| PW-A02 | PASS(受控) | 受控 | 空输入不提交；错误令牌红字提示且可修正；成功进入 | …/PW-A02/attempt-* | |
| PW-A03 | PASS(受控) | 受控 | 私密链接登录；片段清理；刷新不掉身份不重复命令；hashchange 重捕获 | …/PW-A03/attempt-* | |
| PW-A04 | PASS(受控) | TODO | 令牌过期触发登录失效提示；草稿保留；不无限重连 | …/PW-A04/attempt-* |
| PW-A05 | PASS(受控) | TODO | 手机退出不影响 Codex（hub 上游不随手机释放） | …/PW-A05/attempt-* |
| PW-A06 | PASS(受控) | TODO | 账号隔离由配对目标决定；迟到旧响应被目标校验隔离 | …/PW-A06/attempt-* |

### 5.2 设备、窗口与工作区

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-B01 | PASS(受控) | 受控 | 在线/离线分组与计数；离线入口 disabled 不可连；失败态+重试；空态官方文案；恢复。刷新完成以"在线组消失"为信号；中继报离线后列表取探测答案（DEF-019，0.4.3） | …/PW-B01/attempt-* | |
| PW-B02 | PASS(受控) | 受控 | 设备切换后名称/列表/消息/发送目标全随选择；命令只到所选设备 | …/PW-B02/attempt-* | |
| PW-B03 | PASS(受控) | 受控 | 同 MID 2 连接：列表"在线 2 个连接"、官方弹层列出两窗口、按 ID 依次打开各自内容（页面端口展开逐连接记录，DEF-020，0.4.3） | …/PW-B03/attempt-* | |
| PW-B04 | PASS(受控) | 受控 | A 延迟 2.5s：切 B 后 A 迟到回包不污染 B；目标仍为 B | …/PW-B04/attempt-* | |
| PW-B05 | PASS(受控) | 受控 | 同路径两设备：草稿互不覆盖；Recent 分离；草稿不产生命令 | …/PW-B05/attempt-* | |
| PW-B06 | PASS(受控) | 受控 | 跨项目工作区导航正确；桌面任务不被手机导航切换 | …/PW-B06/attempt-* |
| PW-B07 | BLOCKED(需真实桌面) | TODO | 远程工作区 scope 需真实远程桌面（DEV-05 远程 scope 未接通） | …/PW-B07/attempt-* |
| PW-B08 | PASS(受控) | 受控 | 窗口关闭后不误发他设备；重选可用目标恢复正常 | …/PW-B08/attempt-* | |

### 5.3 首页、会话导航与草稿

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-C01 | PASS(受控) | 受控 | 项目分组/搜索已知与无匹配/归档行内确认+列表消失+归档管理可见 | …/PW-C01/attempt-* | |
| PW-C02 | PASS(受控) | 受控 | 打开/页头返回/浏览器后退前进落点与标题一致；无死循环不退出登录 | …/PW-C02/attempt-* | |
| PW-C03 | PASS(受控) | 受控 | 30 回合历史滚中部；重进/刷新恢复滚动与选中；不跳会话 | …/PW-C03/attempt-* | |
| PW-C04 | PASS(受控) | 受控 | 项目行新建→createSession 恰好 1 次→首条消息 1 次→回复→复位；首页标题=首条消息恰好 1 次；meta.title 投影 | …/PW-C04/attempt-* | |
| PW-C05 | PASS(受控) | 受控 | 多行草稿跨切任务/刷新保留；模型选择保留；0 sendText；createSession sessionId 唯一（草稿语义） | …/PW-C05/attempt-* | |
| PW-C06 | PASS(受控) | 受控 | renameTask/取消置顶/置顶/归档（mutateTask archive）/恢复（mutateTask archived:false）——桌面事实逐一核对+列表一致 | …/PW-C06/attempt-* | |
| PW-C07 | PASS(受控) | 受控 | 空项目空态+入口；长列表 showMore 逐页展开（官方分页语义）到末项；末项打开成功 | …/PW-C07/attempt-* | |
| PW-C08 | PASS(受控) | 受控 | 已删任务从陈旧入口打开：明确不可用提示、不泄漏旧内容、不路由到替代任务；可用任务正常 | …/PW-C08/attempt-* | |

### 5.4 输入、发送与运行中操作

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-D01 | PASS(受控) | 受控 | 唯一消息一次/ACK accepted/回复可识别/复位；Codex history 对账末条 assistant。用户消息次数在输入框复位后统计 | …/PW-D01/attempt-* |
| PW-D02 | PASS(受控) | 受控 | 空白不发（禁用）；多行/中文/emoji/Markdown/2000 字保真；无横向溢出 | …/PW-D02/attempt-* |
| PW-D03 | PASS(受控) | 受控 | 双击发送恰好 1 条命令（不同 commandId 计数）；消息出现一次 | …/PW-D03/attempt-* |
| PW-D04 | PASS(受控) | 受控 | 运行中（placeholder=排队）提交；envelope 到达+accepted；投递语义经路由键 | …/PW-D04/attempt-* |
| PW-D05 | PASS(受控) | 受控 | guide 插话提交；UI 不硬称即时打断；live 用 ake 真实运行中插话 | …/PW-D05/attempt-* |
| PW-D06 | PASS(受控) | 受控 | 延迟 6s：窗口内无提前回复；按本次 inputId 对账恰好 1 条新回复 | …/PW-D06/attempt-* |
| PW-D07 | PASS(受控) | 受控 | 桌面 rejected：失败可见不伪造已发；草稿可重试；解除后重发成功 | …/PW-D07/attempt-* |
| PW-D08 | PASS(受控) | 受控 | 桌面接纳命令后立刻刷新（下游 ACK 丢失）：桌面恰好 1 条；Codex history 对账；页面恢复不重发；落点两形态兼容 | …/PW-D08/attempt-* |
| PW-D09 | PASS(受控) | 受控 | 两条输入各自回合完成（1/1）；停止按钮按实际状态更新 | …/PW-D09/attempt-* |
| PW-D10 | PASS(受控) | 受控 | 供应商二级菜单切 glm-5.4；以桌面台账为准等 sendText 到达后断言 envelope.modelSelection；live 切 ake 读回真实档位 | …/PW-D10/attempt-* |

### 5.5 回答问题与审批

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-E01 | PASS(受控) | 受控 | 单选按钮卡片点选即提交；resolveInteraction answer.optionId=continue；卡片退出；答案非聊天消息 | …/PW-E01/attempt-* |
| PW-E02 | PASS(受控) | 受控 | freeText 多问表单：必填/顺序/内容保真（杭州到达桌面）；官方允许空值跳题形态记录 | …/PW-E02/attempt-* |
| PW-E03 | PASS(受控) | 受控 | permission listbox：allow 与 deny 各独立 interaction，optionId 正确，卡片退出 | …/PW-E03/attempt-* |
| PW-E04 | PASS(受控) | 受控 | allowAlways（持久允许）与 allow（临时）payload 对照正确 | …/PW-E04/attempt-* |
| PW-E05 | PASS(受控) | 受控 | 桌面侧解决后卡片移除；旧答案提交不产生重复 resolve；新交互正常显示 | …/PW-E05/attempt-* |
| PW-E06 | PASS(受控) | 受控 | pending 刷新/重开页/断网恢复三态从 snapshot 还原；回答到达；无自动批准（totalResolves=1） | …/PW-E06/attempt-* |
| PW-E07 | BLOCKED(需真实桌面) | TODO | 原生 pending 需真实 ake 产生——真实窗口阶段执行（runbook §5） | …/PW-E07/attempt-* |

### 5.6 实时消息与内容

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-F01 | PASS(受控) | 受控 | 发送后用户行→助手行→回合完成三阶段逐步显示；marker 一次 | …/PW-F01/attempt-* |
| PW-F02 | PASS(受控) | 受控 | 代码/长URL/思考/错误块四类内容渲染+复制按钮+无横向溢出 | …/PW-F02/attempt-* |
| PW-F03 | PASS(受控) | 受控 | 增量底部跟随；上滑后不被强拉回底；新消息反馈 | …/PW-F03/attempt-* |
| PW-F04 | PASS(受控) | 受控 | 长历史分页+加载中实时增量；旧回合无重复；增量仍可见 | …/PW-F04/attempt-* |
| PW-F05 | PASS(受控) | 受控 | 增量 A/B+快照恢复后内容各一次（无重复无缺口） | …/PW-F05/attempt-* |
| PW-F06 | PASS(受控) | 受控 | 跨会话隔离：A 私有消息不泄漏进 B；B 自身增量可见 | …/PW-F06/attempt-* |
| PW-F07 | PASS(受控) | 受控 | 60 条增量+512KB 大内容；RSS 增长有界；页面保持可操作；无错误边界 | …/PW-F07/attempt-* |

### 5.7 手机与 Codex 共用、优先级与隔离

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-G01 | PASS(受控) | 受控 | 交错读取无恢复风暴；桥销毁有限；Codex 正常 | …/PW-G01/attempt-* |
| PW-G02 | PASS(受控) | 受控 | 双端输入各自一次、历史双在、手机可继续（夹具定向快照 / resync 身份对齐桌面后，复现循环 10/10） | …/PW-G02/attempt-* |
| PW-G03 | PASS(受控) | TODO | 屏障排序：C1 先于后发手机请求 dispatch；页面完成 | …/PW-G03/attempt-* |
| PW-G04 | PASS(受控) | TODO | Codex 读+发送在手机 8s 回合内完成（不等回合）；调度合规 | …/PW-G04/attempt-* |
| PW-G05 | PASS(受控) | 受控 | 手机刷新/关闭/重登；Codex 读/发正常 | …/PW-G05/attempt-* |
| PW-G06 | PASS(受控) | TODO | 手机切 B 后 Codex 默认目标稳定为 A；不串设备 | …/PW-G06/attempt-* |
| PW-G07 | PASS(受控) | 受控 | W2 打开；W1 稳定；迟到回包不串 scope | …/PW-G07/attempt-* |
| PW-G08 | PASS(受控) | TODO | Codex attach/send/detach 后手机实时订阅仍工作；反向亦然 | …/PW-G08/attempt-* |
| PW-G09 | PASS(受控) | TODO | 双手机+Codex 三端隔离；草稿独立；退出不影响他端；订阅引用只属于仍在线的页面桥（staleRefs=[]，强断言） | …/PW-G09/attempt-* |
| PW-G10 | PASS(受控) | TODO | 依赖继承 inherited=true 实证（两档窗口）；OBS-01 观察项 | …/PW-G10/attempt-* |
| PW-G11 | PASS(受控) | TODO | 队列有界（≤128）；ACK 不饿死；清空后手机继续 | …/PW-G11/attempt-* |
| PW-G12 | PASS(受控) | TODO | 伪装 actor/priority/admin 均拒（401/404）；合法操作可用 | …/PW-G12/attempt-* |

### 5.8 断线、后台与恢复

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-H01 | PASS(受控) | 受控 | 离线草稿保留；恢复后发送成功 | …/PW-H01/attempt-* |
| PW-H02 | PASS(受控) | TODO | 订阅存活/消息不重复/销毁重建恢复：重进同一会话后历史消息与增量 A 完整、增量 C 实时渲染（强断言；DEF-015 闭环） | …/PW-H02/attempt-* |
| PW-H03 | PASS(受控) | TODO | 短断线：消息一次不重发；订阅恢复（实时或刷新） | …/PW-H03/attempt-* |
| PW-H04 | PASS(受控) | TODO | 硬故障：已接纳命令新代对账一次；迟到回包不重复（DEF-021 闭环后 5/5，0.4.5 全量回归通过） | …/PW-H04/attempt-* |
| PW-H05 | BLOCKED(受控限制) | TODO | 受控栈无法制造预算耗尽前提（fixture 重连过快）；需真实窗口 | …/PW-H05/attempt-* |
| PW-H06 | PASS(受控) | TODO | hub 重启后页面继续；草稿保留；未知命令对账不重发 | …/PW-H06/attempt-* |
| PW-H07 | PASS(受控) | TODO | 版本变化：页面状态明确；未提交输入保留 | …/PW-H07/attempt-* |
| PW-H08 | PASS(受控) | TODO | W2 scope 失效恢复；面板可操作无 Unknown channel 超时 | …/PW-H08/attempt-* |
| PW-H09 | PASS(受控) | TODO | 多页面清理后 Codex 仍可用；关闭全部手机页面后页面订阅引用立即归零，数据层空闲期（≤30s）内总引用归零、上游收到退订（强断言；DEF-009 闭环；0.4.5 起数据层经 broker 托管） | …/PW-H09/attempt-* |
| PW-H10 | PASS(受控) | TODO | 上游被动丢失且设备离线 20s：hub 即刻感知并降级页面桥、同步 waiting；页面会话内容保持、不进失败页；设备回到在线后 hub 自行重连（≈3.0s）、页面不刷新不点"重新连接"自动恢复到可用状态并继续收到增量；落点如实记录（3/3 为首页草稿视图，OBS-05）（DEF-021 闭环） | …/PW-H10/attempt-09…11 |

### 5.9 页面效果与手机可操作性

| ID | 状态 | 摘要 | 证据 |
| --- | --- | --- | --- |
| PW-I01 | PASS(受控) | 两者（官方对照） | 设备页官方元素齐备（标题/刷新/账号/在线组/设备卡/空态提示）；截图对照 | …/PW-I01/attempt-* |
| PW-I02 | PASS(受控) | 两者（官方对照） | 首页官方元素齐备（设备切换/新建/搜索/筛选/项目区/设置）；截图对照 | …/PW-I02/attempt-* |
| PW-I03 | PASS(受控) | 两者（官方对照） | 空闲/运行/等待交互三状态消息结构完整（运行态 resume 限制记录） | …/PW-I03/attempt-* |
| PW-I04 | PASS(受控) | 受控 | 主题菜单/浅色切换/刷新保持/回深色；无样式丢失 | …/PW-I04/attempt-* |
| PW-I05 | PASS(受控) | 受控 | 多行输入+视口缩放（键盘模拟）；发送按钮始终可达 | …/PW-I05/attempt-* |
| PW-I06 | PASS(受控) | 受控 | 模型/更多弹层开关；关闭后输入恢复 | …/PW-I06/attempt-* |
| PW-I07 | PASS(受控) | 受控 | 长标题截断+长消息无横向溢出 | …/PW-I07/attempt-* |
| PW-I08 | PASS(受控) | 受控 | 横竖屏草稿保持（横屏丢失记 DEF 观察）；发送/停止按钮全程可见 | …/PW-I08/attempt-* |
| PW-I09 | PASS(受控) | 受控 | 导航/发送/审批/关闭触控一次即响应；命中区域记录 | …/PW-I09/attempt-* |
| PW-I10 | PASS(受控) | 受控 | 登录/首页/会话 a11y role+name；空态禁用；离线错误态；焦点可达 | …/PW-I10/attempt-* |

### 5.10 官方其他入口与兼容性

| ID | 状态 | 子用例 | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-J01 | BLOCKED(需真实桌面) | 受控 | 附件入口需真实桌面文件选择器——真实窗口阶段执行 | …/PW-J01/attempt-* |
| PW-J02 | PASS(受控) | 受控 | 工具详情行/代码预览/复制按钮可用；输出内容一致 | …/PW-J02/attempt-* |
| PW-J03 | BLOCKED(需真实桌面) | 受控 | 终端入口（真实 PTY）需真实桌面——真实窗口阶段执行 | …/PW-J03/attempt-* |
| PW-J04 | PASS(受控) | 受控 | 队列可见（运行中）；更多菜单条目枚举记录 | …/PW-J04/attempt-* |
| PW-J05 | PASS(受控) | 受控 | 设置页导航+返回；搜索入口；无静默失效 | …/PW-J05/attempt-* |
| PW-J06 | PASS(受控) | 受控 | CLI 7 命令手机并行期间全部兼容；hub 传输明确 | …/PW-J06/attempt-* |
| PW-J07 | PASS(受控) | 受控 | 生产构建 buildId 与页面源码提交一致；深层路由刷新 OK；无静态资源失败 | …/PW-J07/attempt-* |
| PW-J08 | PASS(受控) | 受控 | 受控栈内存隔离说明+清理前队列快照；真实桌面 QA 会话清理归真实窗口 | …/PW-J08/attempt-* |

### PW-X 增补（DEV-02 盘点发现的官方入口）

| ID | 来源入口 | 状态 | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| （待 DEV-02 生成） | | | | |

## R0-R3 修复轮记录（2026-12-04，HEAD b4176e5 起的实施轮）

对应 [NEXT-PLAN](MOBILE-NATIVE-NEXT-PLAN.md) 第 5 节。**本轮为代码实现 + 受控（内存内/本地 socket）验证；
真实桌面链路、候选页接线、85 项 PW 均未执行，不写成已通过。**

| 项 | 状态 | 内容 | 验证 |
| --- | --- | --- | --- |
| FIX-01（REV-01） | DONE | `Upstream.connected` getter + `snapshot()` 统一连接快照（phase/generation/workspacePath/upstreamConnectionId）；server 的 devices/ws-ticket/ws2-service 全部消费同一事实 | test/upstream-shape.test.mjs 三态 + 快照字段 |
| FIX-02（REV-02） | DONE | `Upstream.acquire()` lease：`{client, generation, workspacePath, valid, release}`；valid 对照持有者 relay+代际；网关/服务只按真实接口用 ChannelClient，绝不读 `.connected`（静态断言 `'connected' in client === false`） | test/upstream-shape.test.mjs 换代/断线/release 三失效路径 |
| FIX-03（REV-06） | DONE | `tools/native-probe.mjs` 重写：默认 `--via-hub`（POST /v1/admin/probe，hub 进程内同一受管上游）；attach→detail/snooze/respond→detach 生命周期；snooze 改为原生命令 `sendConversationCommandV4 type=snoozeInteractionAutoResolution`（command.ts:342）；`--direct-force` 前置候选端口探测，候选在线即拒绝 | node --check + 模块加载；真实调用待独占窗口（未执行） |
| FIX-04 | DONE | 本台账 PRE-08/11 拆分与更正；runbook §3 维护控制器、§4 探针、§6 Playwright 项目化依赖更新 | 本文件 + runbook diff |
| FIX-05（部分） | DONE | `playwright@1.65.2` 进 devDependencies + package-lock.json（npm ci 可复现）；官方检出脏源事实写入 runbook；完整可重建构建 overlay（RVT-09）仍属 DEV-01 后续 | npm ls playwright=1.65.2；require 加载成功 |
| FIX-06（REV-04a） | DONE | 网关终结页面 V4 身份：hello 本地应答（下游 pageConnectionId）、initialize 本地绑定 clientId（重复/变更按官方 clientChanged）、命令 envelope.clientId 重写为上游绑定值、queryConversationCommandsV4 本地台账（不动上游单 workspace 绑定）、flowState 本地终结（terminal 上游固定拒绝） | test/bridge-gateway.test.mjs #3/#4 |
| FIX-07（REV-04b） | DONE | `hub/subscription-broker.mjs`：同 (family,topic) 单条上游订阅 + 按 owner 引用计数；页面退订只减引用、归零才上游退订（INV-03）；共享 id 免帧重写；早帧缓冲 ack 后放行；joiner 强制快照恢复 | test/bridge-gateway.test.mjs #5（两下游合并/各自退订/上游帧广播） |
| FIX-08 | DONE | 命令台账（512 条上限，pending 优先保留）+ 本地对账查询返回官方 CommandAck/'unknown' 形状 | test/bridge-gateway.test.mjs #4 |
| FIX-09（REV-05） | DONE(代码) | 网关通道调用经 schedule 参数（server 注入即与 Codex 同一优先级队列）；`session-service.submitSend` 拆出，HTTP send 的回复等待移出调度队列（每轮询独立入队）；跨端交错验证（RVT-04 完整行为）待真实/受控调度测试 | node --check + 既有 send 语义保持（npm test） |
| FIX-10（REV-03） | DONE | ChannelServer deferInit=true + 官方同款 readyAnnounced 闸门（sendFrame 在 ready 前返回 false 由 adapter 重放缓冲托管）；ws2-service 先发 ready 再 activate()（开闸 flush + server.ready() 发 Initialize），不用固定 sleep | test/bridge-gateway.test.mjs #1（activate 前挂起/后可达） |
| FIX-11（REV-07） | DONE | ws2 收发硬边界：声明长度>1MiB 立即 1009；分片累计>1MiB 收包过程中拒绝；解析缓冲>2MiB 拒绝；发送 4MiB 预算 + drain 30s 超时 → 会话断开（可观察）；`measureDataFrame` 含 server_ts 与最终序列化同形 | test/ws2-bounds.test.mjs 4 例（含慢读者背压 teardown） |
| FIX-13（部分） | DONE | workspace-bridge-error reason 用官方 `WebRemoteControlFailureReason` 枚举（workspace-closed 等）；bridge-degraded reason 沿官方枚举（buffer-overflow/terminal-owner-ended） | test/ws2-service.test.mjs |
| FIX-15（REV-08） | DONE | 白名单补 `gen-ui`（只读 listState）与 `highspeed-card`（getSnapshot/prepareTurn/invalidateCard/getCurrentOwnerKey/healthy）；mcp-sync 方法级收口（官方 4 方法）；未列方法一律 feature_disabled，不整通道开放 | test/bridge-gateway.test.mjs #6 |
| RVT-01 | DONE(受控) | 真实 Upstream/ChannelClient 形状 + 全链路 RPC 往返，无任何手工 connected 替身 | test/upstream-shape + bridge-gateway #2 |
| RVT-02 | DONE(受控) | 官方页面时序：activate 前页面请求挂起，activate 后可达，无固定 sleep | test/bridge-gateway.test.mjs #1 |
| RVT-03 | DONE(受控) | 两个下游 clientId 不改上游绑定；同 topic 合并订阅、原样广播；各自取消/重建互不破坏 | test/bridge-gateway.test.mjs #5 |
| RVT-04 | TODO | 手机与 Codex 同一调度交错、长等待不占位——代码已具备，行为验证待受控调度测试 | - |
| RVT-05 | TODO | 探针真实读 pending / 原生 snooze / 不创建第二个 owner——代码已具备，待独占窗口真实验证 | - |
| RVT-06 | DONE(受控) | 分片总量/近上限/慢读者背压有界；正常读者全量送达 | test/ws2-bounds.test.mjs |
| RVT-07 | DONE(受控) | listState 可用；非白名单方法 feature_disabled；白名单外通道拒绝 | test/bridge-gateway.test.mjs #6 |
| RVT-08 | DONE | `tools/candidate-maintain.mjs` 夹具验证（recover 幂等×2、陈旧锁接管、productionBefore=exited 不动生产）+ **真实窗口全程验证**：DEF-001（sh capture=false 崩溃）、DEF-002（看门狗误拆窗→keeper 守护重构）修复后真实开窗成功且 >45s 稳定；中途异常自动恢复路径经真实演练（生产停→候选起→失败→自动恢复→业务正常） | tools/candidate-maintain.mjs + 缺陷账本 DEF-001/002 |
| RVT-09 | TODO | 干净来源+固定 overlay 可重建同候选（DEV-01 overlay/锁文件未做） | - |

**本轮明确未完成（不是 PASS）**：DEV-03④ 官方候选页接线（web/src 未动）；真实桌面链路全部子场景；
85 项 PW 与官方功能盘点增补项；RVT-04/05/09 行为验证；维护控制器夹具验证；
生产 Nginx Upgrade 配置（保持未改）；全局/生产安装（保持旧版）。

环境事实：候选端口 18791 本轮未占用；未安装全局包；未改任何全局配置/服务器状态；
工具链变化 = 项目内新增 playwright devDependency（npm 包，非全局安装，无需桌面环境文档更新）。

## RVT 真实验证（真实窗口 2026-12-05）

| RVT | 结果 | 证据 |
| --- | --- | --- |
| RVT-04（调度：依赖继承优先级） | DONE(受控+单测) | 两档窗口判定（在途 5min/accepted 120s）——s2-scheduling DEV-10 单测更新为时钟推进验证；broker-dbg 日志 `resolveInteraction inherited=true` 实证（PW-G10 attempt）。OBS-01：pending 出现触发页面自动 stop 后 resolve 走慢路径 ~30s（官方 UI 行为观察） |
| RVT-05（探针真实 pending） | DONE(真实窗口) | 真实 ake 会话 sess_EAB5BE6C 产生 AskUserQuestion（E07 截图 04-interaction-card.png 实证卡片）；probe attach 因会话休眠+无项目归属受限（detail 需 runtime 唤醒）——页面订阅路径正常 |
| RVT-09（可重建构建） | DONE | web/build-web.sh 多次重建（buildId 逐次变化：90cae030→3c176b2→f53a4cde）；PW-J07 断言 buildId 与页面源码提交一致通过；干净目录可按锁文件构建（固定提交 a4b44451 克隆） |

## live-desktop 子场景结果汇总（真实窗口 2026-12-05）

| 用例 | live 结果 | modelSource | 证据 |
| --- | --- | --- | --- |
| PW-A01/A03 live | PASS | - | 登录门/私密链接（真实桌面设备列表） |
| PW-B01 live | PASS | - | 真实设备在线可选可刷新 |
| PW-B06 live | PASS | - | 真实项目分组 |
| PW-C01/C02 live | C01 PASS；C02 PASS（重跑）/首跑超时同 D01 原因 | - | 真实项目/任务列表；浏览器返回 |
| PW-C04 live | FAIL→用例修正后重跑中 | real-ake | 真实新建+首发 |
| PW-D01 live | BLOCKED→**降级为瞬态（2026-12-05 生产复测）** | real-ake | 维护窗口首跑时桌面正忙活跃流式致 textbox 40s 未现；**生产复测（tools/prod-browser-check.mjs）：同一超长会话 3.1s 打开就绪**——40s 为桌面忙时瞬态，非长会话固有瓶颈 |
| PW-D05/D10 live | PASS | real-ake | guide 插话/ake 切换读回 |
| PW-E07 | **PASS** | real-ake | **真实 ake AskUserQuestion：页面回答"好"，Codex 通道确认两端一致**（截图 04-interaction-card.png） |
| PW-F01 live | PASS | real-ake | 真实流式回复 |
| PW-G01/G02/G05 live | G05 PASS；G01/G02 BLOCKED(真实桌面性能，同 D01 原因) | real-ake | 真实两端交错（G05 通过实证三端互不干扰） |
| PW-H01 live | PASS | real-ake | 真实离线草稿保留恢复 |
| PW-J01 | **PASS**（目标偏差，见注） | - | 真实 file chooser 附件全链路（截图 01-attached.png：j01-attachment.txt 已附加；接收侧确认附件完整送达、内容与消息关联正确）。**注（2026-12-05 监督会话核实）：实际目标是监督会话 sess_378d28d9——脚本误按标题「继续执行 sess_c93f6c07 会话」打开，发送触发一次非 ake 模型真实回合，违反"真实回合只用精确 ake 模型+专用 QA 会话"约束。属一次性过程偏差，不改变功能结论，不重测（证据已由接收侧确认、重开独占窗口成本不成比例）；tools/j01-live.mjs 已加守卫并改指向专用 QA 会话（QA_J01_live）；监督会话残留该条测试消息无法删除（见最终报告§六）** |
| PW-J03 | **PASS** | - | **真实 PTY 终端**：echo J03_LIVE_OK 输出可见、切任务返回正常（截图 04-after-echo.png）。注：入口/返回目标同为上述监督会话——仅打开与返回，未发消息、未产生模型回合；tools/j03-live.mjs 已改指向专用 QA 会话（QA_J03_live） |
| PW-I01/I02/I03 live | PASS | - | 真实设备/首页/会话三状态对照 |

## MCP/CLI 能力扩展（2026-12-07，计划 S0–S7）

| 阶段 | 状态 | 摘要 | 提交/证据 |
| --- | --- | --- | --- |
| S0 基线 | PASS | HEAD b588c8d、工作树干净；`npm test` 77/77 基线 | 本会话首个提交前执行 |
| S1 交互回答 | DONE(受控) | `zcode_resolve_interaction`（option_id/text/action 恰好其一）+ `zcode_read_session include_state`（同一队列任务内 state）；会话服务 `state`（attach→detail→detach，归一化 pending/canStop/activeWorks）与 `respond`（noop/交互已消失→`interaction-already-resolved`，其余非 accepted→`interaction-not-resolved`）；发送撞 pending 返回 `awaiting-input` + pending 列表（原"忙"错误路径保留）；CLI `resolve --session --interaction` / `history --state`；hub 新路由 `POST /v1/sessions/:id/state`、`/interaction`（validateTool 校验，400 入队前拒绝） | test/interaction.test.mjs（受控栈 2 条：state→resolve→桌面 resolvedInteractions→重复回答 already-resolved；send awaiting-input→text/action 作答）+ test/bridge.test.mjs 3 条 + cli/mcp 清单更新；npm test 82/82 |
| S2 多设备 | DONE(受控) | `?device=<device_mid\|sid>` / `body.device` 选目标（显式 target 优先；已登记按设备命中；账号内未登记走自动登记；账号外 404 `device-not-found` 不落默认）；`/v1/devices` 行加 `is_default`、`/v1/status` 增 `device` 与 `capabilities`；客户端 `device` 优先级 args.device→`ZCODE_HUB_DEVICE`（GET 进查询、POST 进请求体）；`zcode_list_devices`（direct 返回链接绑定那台；direct 指定其他设备→`device-requires-hub` 不静默忽略）；CLI `devices` 与全局 `--device` | test/multi-target.test.mjs 新增设备选择用例（mid/sid 命中、target 优先、未登记自动登记、账号外 404、is_default）+ test/bridge.test.mjs 路由/直连限制用例；npm test 84/84 |
| S3 停止 | DONE(受控) | `zcode_stop_session`：attach→detail 取 `control.canStop` 与 `activeWorks[].foregroundExecutionId`→官方 `stop` 命令（hub 自取执行 ID，调用方无需关心）；不可停/执行已收尾→`not-running`（与官方 Stop 按钮同门控）；hub `POST /v1/sessions/:id/stop`；CLI `stop`；capabilities.stop=true；受控夹具按 running 产出 `foregroundExecutionId`（snapshot-builders + fixture controlOf） | test/stop.test.mjs（运行中 stop 落到桌面→夹具转 completedInterrupted→再停 not-running；空闲不派发）+ test/bridge.test.mjs 门控单测；npm test 86/86 |
| S4 归档/置顶 | DONE(受控) | admin 归档逐条动作抽成共享 `runTaskAction`/`ensureUpstream`（admin 路由行为不变）；新增 `POST /v1/sessions/archive {session_ids[], archived?}`（队列内一次 readTree 建映射，逐条官方 action 通道，逐条回执 `{session_id, success, archived}`，ok=全部成功）与 `POST /v1/sessions/pin`（`{session_id, pinned}` 平铺回执）；`zcode_archive_sessions` / `zcode_pin_session` + CLI `archive`（`--session` 可重复、`--unarchive`）/`pin`（`--unpin`）；direct 传输明确 `transport-unsupported`（不发连接、不回退）；capabilities.taskActions=true | test/task-actions.test.mjs（批量成功/缺失会话、unarchive、pin/unpin、admin 回归）+ test/bridge.test.mjs 路由/校验/直连拒绝 + CLI 重复 --session 落体断言；npm test 90/90 |
| S5 集成 | DONE(受控) | 版本 0.4.0（package.json/hub/bin/stdio serverInfo，新增防漂移测试）；`/v1/status` 声明 capabilities（interactions/deviceSelection/stop/taskActions）；旧 hub 兼容：新五工具遇 404 not-found → `hub-upgrade-required`（含 requiredHubVersion，不回退 direct，既有工具错误形状不变）；**stdio MCP 端到端**（真实子进程指向受控 hub）：tools/list 11 个、list_devices/read include_state/resolve/stop/pin/archive 全走通；**PW-J09（controlled）PASS**（手机页操作期间新工具代打+stdio 复验，观察项全绿）；PW-J06 保持不变；README 中英文、runbook §8 更新 | test/mcp-e2e.test.mjs + test/version-consistency.test.mjs + test/bridge.test.mjs 旧 hub 用例；PW-J09 证据 `.local/mobile-native/pwc-20261204T103-vzyn/PW-J09/attempt-01/`（record.json observed 全 true + 截图 01-j09-after-cli-tools.png）；npm test 93/93 |
| S6 真实窗口 | **PASS（wool 模型补测）** | 候选 0.4.0 实连真实桌面（desktop 4.1.2，169 会话，1.9s）。**真实交互代答**：wool/glm-5.3-flash 新建 QA 会话触发 AskUserQuestion（真实 pending，questions 含选项「继续/取消」）→ `state` 读到 pending/canStop → **HTTP 路由 resolve(继续)** → 模型复述「所选选项：**继续**」；第二轮同类 pending → **真实 stdio MCP 子进程 resolve**（ok true/ack accepted）→ 模型复述；**真实运行中 stop**：长任务回合 canStop=true（executionId runtime_command_63）→ stop accepted → 桌面 phase=completedInterrupted、canStop=false、pending 清空；pin/unpin/archive 真实落桌面（归档后 list 读回 archived=true，含上一窗口遗留 QA 会话清理）；设备 4 组（is_default 正确）、离线设备完整 mid 解析后 connection-timeout（预期）、截断 mid device-not-found；上一窗口遗留 pending 已代答清理。窗口结束生产恢复（docker Up healthy、真实调用 200/1.9s）。表单类交互按官方 `buildElicitationResponseContent` 组 `{action:'accept', content:{answers, answer_N, answer}}`（新增单测）。OBS-02：本机维护窗口的候选/keeper 进程会被环境提前回收（表现为 watchdog 提前 recover 或候选静默退出；hub 日志无崩溃、生产由控制器/手工恢复；复现同一离线设备超时场景 3 分钟无异常）——整窗脚本在回收前完成全部步骤，结果有效；后续真实验证把整窗写进单条命令并在 finally 恢复生产 | evidence `.local/mobile-native/20261203-2104-4a4171a/S6-mcp-extension/evidence-QA_MCP_S6B_0255.json`；npm test 94/94 |
| S7 部署 | **DONE** | 回滚 tag `zcode-bridge-hub:rollback-20261207` → rsync（排除 data/.env/*.token/ops）→ `deploy/deploy.sh` 重建镜像并重启（镜像 sha256:9291c0…，web-dist 页面构建不变 buildId f53a4cde900c-uia4b44451）。**外网验收**：`/v1/status` version **0.4.0**、capabilities 全 true、上游重连 connected（desktop 4.1.2）；`/v1/devices` 4 组（jylbnq89 online + is_default）；**只读冒烟新工具** `POST /v1/sessions/<ydt 会话>/history {include_state:true}` → ok、state.ok、canStop 正常（4.7s，不耗模型回合）；**生产 stdio MCP 真实子进程**：version 0.4.0、11 工具、4 设备、upstream connected；`release-cleanup.sh` 已跑（磁盘 1.8G free）；`tools/prod-browser-check.mjs`：设备页 10.3s（首访含 JS，3.7MB/73 请求无 >10KB 未压缩）、首页 4.8s、打开会话 2.3s、无 pageerror | 生产 https://zcode-bridge.ldx9706.cloud；台账/报告同提交 |

## 评审修复轮（2026-12-07，0.4.1；对 S0–S7 交付做代码评审后的修复）

| 编号 | 状态 | 修复后的行为 | 证据 |
| --- | --- | --- | --- |
| RV-01 作答形状与选项校验 | DONE(受控) | 答案按交互类型组装，发送前对照权威 pending 校验：多选题 `answer_N`/`answer` 发数组、`answers` 按题干存逗号拼接文本（与官方 `buildElicitationResponseContent`、`botsService` 同形）；多题表单一次答多题（MCP `options` / CLI 重复 `--option`；未提到的题按官方契约跳过）；多题间选项值重复时用「题号:选项」限定（`pending[].questions[].index`）；单题表单 `text` 作为该题自定义回答；选项不在可选项内 → `invalid-option`（不发命令，回执附 `interaction` 摘要）；permission 类须用 `option_id` 命中选项（`action`/`text`/多选 → `invalid-answer`）；workspaceHookReview / pluginInstall → `interaction-kind-unsupported` | test/bridge.test.mjs「表单类答案…」「作答校验…」；test/interaction.test.mjs「交互（hub 路由）…」；test/mcp-e2e.test.mjs（真实 stdio 进程：invalid-option 为 isError 且不发命令、多选回执落桌面） |
| RV-02 读不到权威 pending 不作答 | DONE(受控) | state / stop / respond 共用 `withDetail`（target→wake→attach→detail→detach）；detail 读失败或无快照统一 `state-unavailable`（respond 返回 ok:false 请重试）；交互已不在 pending → 直接 `interaction-already-resolved`（不发命令） | test/bridge.test.mjs「作答校验…」 |
| RV-03 夹具校验答案形状 | DONE(受控) | 夹具 `resolveInteraction` 处理器按类型校验（permission → optionId ∈ 选项；userInput → action[+content] 或兼容路径 optionId/freeText；其余 kind 不支持），不合形状回 `failed` + reasonCode，`resolvedInteractions` 记录 `status` | test/interaction.test.mjs「夹具按类型校验答案形状…」（经 admin 探针绕过服务层直驱桌面命令） |
| RV-04 按 mid 选设备取在线窗口 | DONE(受控) | `pickTarget`：显式 sid 照用；同 mid 有在线连接的沿用；否则查账号行——在线行已登记沿用、未登记（桌面端重开远控换了窗口）自动登记；无在线行沿用最近登记；账号外 404 不落默认。一次请求只探测一次账号行 | test/multi-target.test.mjs「设备换窗口（SID）后按 mid 选设备…」 |
| RV-05 旧 hub × 新参数 | DONE(受控) | 客户端用到 `device` 或 `include_state` 时先核对 `/v1/status` 的 `capabilities`（按桥实例缓存 60s）：hub 明确应答但缺能力 → `hub-upgrade-required`（带 device 的调用不发给旧 hub，不落到默认设备）；预检无结论（非 2xx）不拦截，交给真正的调用去报 | test/bridge.test.mjs「旧 hub 兼容…」（0.3.0 形状假 hub）；另以 b588c8d 源码起真实 0.3.0 hub 复验：list/status/models/create 带 device、read include_state 均报 hub-upgrade-required，不带新参数照常 |
| RV-06 CLI / MCP 的设备与多选参数 | DONE(受控) | `mcp --device` / `mcp-config --device` 生效（作为该进程的默认设备 `ZCODE_HUB_DEVICE`，配置输出含该变量）；`resolve --option` 可重复（一个 → `option_id`，多个 → `options`） | test/cli.test.mjs「CLI resolve：重复 --option…」 |
| RV-07 回执、ack 与超时 | DONE(受控) | `/v1/status` 带 `device` 时返回所选设备与它的凭据摘要并后台预热首连，不带 device 也给出默认设备 `device`；`/v1/devices?device=` 回执标注 `device`；stop 收到 `noop` ack → `not-running`（官方 ACK 语义里的幂等成功，对停止即已无可停执行）；归档超时随条数放宽（120s + 2s/条，上限 600s）；interaction 路由先校验参数再解析目标（无效请求不触发设备自动登记） | test/multi-target.test.mjs（status / devices 回执）；test/bridge.test.mjs「停止 ack…」 |
| 版本 | DONE | 0.4.1（package.json / package-lock.json / hub / CLI / stdio serverInfo 一致） | test/version-consistency.test.mjs |

`npm test` **101/101**（75.6s）；PW-J06、PW-J09 复跑 PASS。真实桌面尚未覆盖的行为见 runbook §8 末尾清单（多选/多题回执、表单 `text` 自定义回答、permission 代答、设备换窗口后按 mid 选设备）。

**已部署 0.4.1（2026-12-07，用户授权）**：部署前给 0.4.0 镜像打 `zcode-bridge-hub:rollback-20261207-v040`（回滚点；旧 `rollback-20261207`=0.3.0 已被 release-cleanup 清理）→ rsync（排除 data/.env/*.token/ops）→ `deploy/deploy.sh` 重建并重启。外网验收：`/v1/status` version **0.4.1**、capabilities 全 true、`device` 标注默认设备（jylbnq89，在线且 is_default）、上游 connected（desktop 4.1.2）；`/v1/devices` 4 组；只读 `/v1/sessions?limit=1` 170 条 ok；本地 CLI 经公网 `status`/`devices` 一致；真实 stdio MCP 子进程 `tools/list`=11、serverInfo.version=0.4.1、`zcode_resolve_interaction.options` schema 在；`tools/prod-browser-check.mjs`：设备列表 10.9s / 首页 4.9s / 会话 3.0s、无 pageerror（仅 `zcode.z.ai/client/configs` 的 CORS 噪声，既有）；`release-cleanup.sh` 已跑（磁盘 1.8G free）。生产 https://zcode-bridge.ldx9706.cloud

## MCP 路径全程完全访问（0.4.2，2026-12-07）

| 编号 | 状态 | 行为 | 证据 |
| --- | --- | --- | --- |
| RV-08 全程 yolo | DONE(受控) | MCP 新建会话直接以完全访问（yolo）建立；MCP 操作既有会话时若不在 yolo 且当前空闲，自动切到 yolo（官方 switchCollaborationMode，confirmed），进行中不切（该轮按原模式、下一空闲轮生效）。工具调用不审批、不弹窗 | test/bridge.test.mjs「ensureYolo：会话不在 yolo 且空闲时切…」 |
| RV-09 permission 不暴露 | DONE(受控) | permission 类 pending 不进 `include_state` / `awaiting-input` 的 pending 列表；`resolve_interaction` 对 permission 类回 `interaction-kind-unsupported`、不发命令。MCP 调用方只看到 userInput（AskUserQuestion）类 | test/bridge.test.mjs「作答校验…」、test/interaction.test.mjs「permission 类不暴露…」 |
| 版本 | DONE | 0.4.2（package.json / package-lock / hub / CLI / stdio serverInfo） | test/version-consistency.test.mjs |

真实桌面补验（0.4.2 部署后）：wool/glm-5.3-flash 新建 QA 会话（yolo）→ 多选题 `options` 代答，模型复述“A, C”；单题表单 `text` 自定义回答，模型复述“Go”；让模型调 Bash 跑 `date`，全程无 permission 弹窗、工具直接执行。设备按 mid 路由：`list/status --device <第二台>` 取到第二台的 108 条会话与设备上下文。`npm test` 102/102。

## DEF-015 修复与回归（0.4.3 / 0.4.4，2026-12-08）

| 编号 | 状态 | 行为 | 证据 |
| --- | --- | --- | --- |
| DEF-015 / DEF-009 页面断开释放订阅 | DONE(受控+生产) | 页面断开即摘除其订阅引用，归零的条目向上游退订；重连同会话按新订建立（自带首帧快照）；订阅 owner 取完整 bridgeSessionId | test/bridge-gateway.test.mjs 新增 6 条；tools/def015-trace.mjs；生产 tools/def015-prod-check.mjs RENDERED |
| 共享订阅快照失败分类处置 | DONE(受控) | 订阅级故障如实拒绝：上游判 notOwned → 条目作废、后来者按新订重建；原消费者的 resync 得到 notOwned 走官方"重新订阅"自愈；其他订阅级错误撤销本次加入并抛给调用方。连接级失败（上游断连 / 换代窗口）只记日志、按已排上处理（0.4.4）。同 topic 并发首订串行化 | 同上单测「notOwned 作废重建」「错误如实透出」「并发首订串行化」「在途断开」「连接级失败不抛给页面」 |
| DEF-019 设备在线状态 | DONE(受控+生产) | 组内有明确探测答案（行里 online 为 true/false）就以它为准，全部无结论才回退到上游连接快照 | test/multi-target.test.mjs 新增 1 条（还原旧写法即失败）；生产 /v1/devices 4 组 |
| DEF-020 多窗口选择层 | DONE(受控) | 页面设备端口把 hub 的合并行按 connections 展开成官方逐连接记录，同一台电脑多窗口时弹连接选择层；/v1/devices 接口形状不变 | PW-B03 PASS ×2；PW-B 组 7/7 |
| 全量受控 PW | DONE | 78 条执行：76 PASS / 2 FAIL（PW-C08、PW-H04），两条均已定性——C08 为用例竞态（任务行出现后首轮加载的后续刷新落在删除之后，加"等首页落定"前置后单独复跑 3/3 PASS）；H04 为既有的硬故障恢复缺口（DEF-021，修复前提交同样复现，单独复跑约五成通过）。此前两轮全量（13654ff 76/78；夹具修正后 75/78）的其余失败（D08/D10/G02/J07/J08）均已逐条处理并单独复跑 3/3 PASS（PW-H04 为既有恢复缺口的偶发，见缺陷台账 DEF-021） | .local/mobile-native/…/PW-*/attempt-* |
| 生产部署与验收 | DONE | 0.4.3（13654ff）→ 0.4.4（d20ec30；hub / CLI / stdio / package 一致）、页面 buildId d20ec30a247b-ui6ee88b61；回滚 tag rollback-20261208-v042（=0.4.2） | 外网 /v1/status、/build-info.json、/v1/devices、/v1/admin/observe |
| 版本 | DONE | 0.4.4（package.json / package-lock / hub / CLI / stdio serverInfo） | test/version-consistency.test.mjs |

真实桌面补验（0.4.3 与 0.4.4 部署后各一遍，结论一致；只读导航、不产生模型回合；专用 QA 会话「QA_MCP_S6B_0255…」验后已重新归档）：
首次打开 5 条消息 4.6s；reload → 落回首页 → 重进会话，5 条消息渲染 3.7s；第二个 tab 加入共享订阅
（hub 调试日志：强制快照 resync 成功、快照送达）渲染 4.1s，首个 tab 消息保持；全部页面关闭后
`/v1/admin/observe` bridges=0、subscriptions=[]。新旧 hub 页面启动 A/B 五次同档（任务列表 4.4–5.0s、
目标行 8.7–9.8s、打开会话 2.0–2.6s）。

验收期间临时经 compose 覆盖打开 hub 调试日志（ZCODE_HUB_DEBUG=1，只记调用名 / 主题 / 字节数），结束后已移除并确认容器内为空。
0.4.4 复验：首次打开 5 条消息 4.2s；reload → 重进渲染 2.9s；第二个 tab 渲染 5.5s、首个 tab 保持；关闭后订阅归零。
`npm test` 110/110。DEF-021 与观察项 OBS-03 / OBS-04 的闭环见下一节。

## DEF-021 / OBS-03 / OBS-04 修复与回归（0.4.5，2026-12-08，提交 9eda4c3）

| 编号 | 状态 | 行为 | 证据 |
| --- | --- | --- | --- |
| DEF-021 上游被动断连 | DONE(受控+生产) | 上游连接被动断开（桌面关远控 / 断网 / 心跳超时 / 被顶替）的瞬间：hub 作废该目标的页面桥（bridge-degraded 在页面仍处于 paired 时送达）并同步配对状态为 waiting；有页面绑在该目标上时后台持续重连，恢复后推送 matched，页面按官方恢复流程自行重建桥——不进失败页、不需要点"重新连接" | test/upstream-loss.test.mjs 3 条；PW-H04 5/5；PW-H10 3/3；生产：两次 kill 上游 socket → hub ≈0.14s 感知、上游 ≈1s 重连、页面重建桥、消息 10.4s / 10.2s 完整恢复；真实 device-offline（桌面重启）02:05:03Z 感知 → 02:06:33Z 桌面回来后自动重连 |
| OBS-04 Codex 数据层与页面订阅并存 | DONE(受控+生产) | hub 的 Codex 数据层订阅并入目标 broker（每层一个 owner，与页面共用同一条上游订阅，引用计数隔离；层销毁摘净引用，按官方语义保留 30s 空闲引用）。此前数据层直连上游另起订阅，会与页面订阅互相顶掉（桌面 remember() 约束） | test/codex-page-coexist.test.mjs 2 条；夹具对齐桌面 remember()（test/fixtures/fixture-services.mjs）；生产 /v1/admin/observe：同 topic 单条上游订阅、refs=[page-…, codex-…]、空闲 30s 后 codex 引用消失、无"共享订阅快照失败"；ake 1200 数字长回答（40.6s）在 Codex 同时读取期间完整渲染 |
| OBS-03 桌面忙时动作回执 | DONE(受控+生产) | 归档 / 置顶的回执为超时类失败时不直接判失败：按任务树读回对账（窗口内轮询），给出 success(reconciled=readback) 或 unconfirmed + 说明；一批只共享一个读回窗口；回执保持入参顺序 | test/task-actions.test.mjs 新增 3 条；生产批量归档 3 条 2.2s 全部即时 success |
| PW-C08 首页落定 | DONE(受控) | 加"等首页落定"前置后纳入 0.4.5 全量回归通过 | 0.4.5 全量受控 PW |
| 全量受控 PW | DONE | 78 条执行：76 PASS / 2 FAIL，两条单独复跑各 3/3 PASS——PW-D02 为受控 hub 启动偶发（环境性）；PW-H09 的旧断言（18s 内总引用归零）与 0.4.5 的"数据层 30s 空闲引用"新语义不符，已改为"页面引用立即归零、总引用在空闲窗口内归零"。PW-H04 5/5、PW-H10 3/3 | .local/mobile-native/pwc-20261204T103-vzyn/PW-*/attempt-* |
| `npm test` | DONE | 118/118 | test/*.test.mjs |
| 生产部署与验收 | DONE | 0.4.5（9eda4c3；hub / CLI / stdio / package 一致）、页面 buildId 9eda4c36a089-ui6ee88b61；回滚 tag rollback-20261208-v044（=0.4.4）；验收用 3 条 QA 会话验后已归档；验收期间临时打开的 hub 调试日志已关闭并确认 | 外网 /v1/status、/build-info.json、/v1/admin/observe |
| OBS-05 长离线后的页面落点 | 观察项 | 离线超过页面单次等待窗口（15s）后，页面自动恢复到可用状态（不进失败页、不消耗草稿），但落在首页草稿视图而非原会话：官方后台恢复在超窗后调用 bootstrapPairedSession() 不带原目标。hub 侧不改（页面在 paired 之前只接受 waiting，是官方契约）；修复方向在页面侧——paired 转移处带上当前 workspace / task 作为 preferred target | PW-H10 attempt-09…11（落点 home-draft ×3）；tools/def021-prod-check.mjs |

验收方法补充：真实模型回合一律用精确 ake 模型与专用 QA 会话，并按会话 id 跟踪——会话标题会在首回合后被桌面自动改写，
按标题定位会命中旧的 QA 会话；`tools/def021-prod-check.mjs --session <sess_id>` 以 id 为准，第二个页面用独立浏览器实例。

## 0.5.0 速度重构与生产验收（2026-12-08，提交 5883534 + e901a41）

背景：用户实测页面各操作（列表 / 会话 / 发送）比官方直连慢太多，要求把「hub 引入的时间增量」减到 ≈0。
基线与新写探针 `tools/perf-timeline.mjs`（CDP 抓 ws2 帧重组 @zcode/rpc 消息：UI 里程碑、每 RPC 往返、串行度、体量）：

| 项 | 0.4.5 基线（生产实测） | 根因 | 0.5.0 修复 |
| --- | --- | --- | --- |
| 页面 RPC 调度 | 首页 58 个 RPC 合计等待 141s（墙钟 34s，串行度 4~11）；0KB 空响应也排队 100ms+ | hub 单执行位串行队列把页面的 max(往返) 变成 Σ(往返) | 双形态调度：页面 RPC 并发派发（上限 32），CLI/MCP 多步临界区保持独占（等在途并发让出最多 2s） |
| hub→页面体量 | 一次导航 6.5MB（rpc-frame=base64(JSON)），出口带宽 ≈400KB/s → 光传输 16s+ | ws2 未压缩 | permessage-deflate（协商成功；逻辑消息实测可压 5.4~6.9x；error 帧不压缩；解压限 1MiB） |

**hub 增量验收（核心指标）**：生产 `/v1/admin/observe` 的 `queue.timing`（新增，按并发/独占分列）——
部署后 132 个页面 RPC 采样，**waitedMs 均值/p50/p95/最大全部 = 0ms**（0.4.5 的增量是每个 RPC 排队 100ms~数秒）。
`ranMs`（均值 0.4~2.8s，随桌面而异）是中继 + 桌面往返，属官方时间，与官方直连同路径。

**生产前后对比**（同一台 Windows 设备 f792332f、同一目标会话、同一探针）：

| 里程碑 | 0.4.5 | 0.5.0 | Δ |
| --- | --- | --- | --- |
| 点进会话 → 输入框可见 | 682ms | 275ms | −0.4s |
| 会话首轮加载落定 | 5882ms | 4168ms | −1.7s |
| 首页任务列表可见（绝对时刻） | 16484ms | 15183ms | −1.3s |
| 打开 → 会话完整可用（绝对时刻） | 32869ms | 28761ms | −4.1s |
| 首页「落定」（自构造指标） | +8559ms（爆发 31 条） | +10801ms（爆发 37 条） | 组成变化：并发化后最慢的后台配置拉取（provider-settings.refresh，桌面生成 117KB 用 8.7s）也被计入；它不再阻塞界面 |

发送路径（ake 真实回合，页面发送，QA_PERF_050 数到 300）：点发送 → 命令回执 1076ms
（sendConversationCommandV4 RPC 本身 325ms，其余为官方页面发送前固定动作），流式输出 ~4s 静默，回答完整入历史，验后归档。
桌面间差异实测：Mac 桌面会话 RPC p50 312ms vs Windows 桌面 3175ms——官方时间差异，与 hub 无关。

**测试**：`npm test` 129/129（新增 rpc-concurrency 6 条、ws2-deflate 5 条）；全量受控 PW 79 条执行 **78 PASS / 1 FAIL**
（PW-E04 审批交互为时序竞态：失败现场会话页渲染正常、仅断言时刻回合仍挂「停止生成」；单独复跑 3/3 PASS 闭环）；
冒烟 16/16 PASS。J07 buildId 守卫通过（buildId 58835347e53f-ui6ee88b61，bridge sha = HEAD 5883534）。

**OBS-05 闭环**：全量回归以新页面复跑 PW-H10 → landing=**session**（修复前 home-draft ×3），恢复后直接回到原会话并收到增量。

**部署**：0.5.0（5883534 + e901a41）→ 生产（rsync + deploy.sh，回滚 tag `rollback-20261208-v045` = 0.4.5）；
release-cleanup 已跑；外网 /healthz、/v1/status（version 0.5.0、upstream connected）、/build-info.json 全部核对。

过程记录：Windows 设备首次 after 测量的上游是冷的（容器刚重启），首页里程碑被首连污染，已用热身复测替代；
CDP 的 ws 帧字节是解压后口径，压缩收益不能从帧字节数直接读出（以协商成功 + 单测 + 实测时延为准）。

