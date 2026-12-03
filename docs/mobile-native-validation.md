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
| PRE-01 | PASS | HEAD `4a4171a`（main，工作区干净）；无项目级 AGENTS.md；适用全局规则已加载 | environment.json#pre01 |
| PRE-02 | PASS | node@22 v22.23.2 / node@26 v26.7.0 / pnpm 11.24.0(工作区 10.33.2)；磁盘 105Gi；Intel macOS 15.7.9 | environment.json#pre02 |
| PRE-03 | PASS | vendor 协议 revision `a9fe401e`；官方 UI 检出 HEAD `a4b44451`（/private/tmp，脏：lockfile+bridge-mobile）；桌面 4.1.2；runtime.mjs:21 拒绝远程身份 | environment.json#pre03 |
| PRE-04 | PASS | MCP 打开/点击/缩放/截图全部成功；截图 OCR 读取与 DOM 快照一致；发现并记录全通道无视觉 + OCR 替代 | pre04 截图 + environment.json#pre04 |
| PRE-05 | PASS | 独立 Playwright 1.66.0-alpha + Chrome 158：双隔离 context、isMobile/hasTouch 生效（带 viewport meta 页 innerWidth=390）、离线切换、trace 写入 | pre05-standalone.mjs 输出 |
| PRE-06 | PASS | healthz/GET / 均 200；browser-smoke 重跑 PASS（真实令牌登录→列表→隔离→离线→0 pageerror） | browser-smoke 输出 |
| PRE-07 | PASS | 接入路径盘点完成：测试客户端显式 transport；未改任何全局配置 | environment.json#pre07 |
| PRE-08 | PASS | 接入门禁落实：方式1 不可行（桌面单窗口架构，实测 Cmd+N 无效、文件菜单无新建窗口）；采用方式3 独占切换并完成机制验证（候选 hub :18791 真实连通桌面、单 owner 顶替语义实测、恢复验证）；桥工作区动态性发现；ake=`new-provider-2/ake_code`；QA 会话与 2.3 触发在 DEV-03 窗口执行 | environment.json#pre08 + pingpong-hub.log |
| PRE-09 | PASS | 服务器只读盘点：容器 healthy、compose /opt/zcode-bridge/hub、Nginx 443→18790、回滚镜像 rollback-20261203 在位；磁盘 95%（服务器不做大构建） | 会话输出（已转录 runbook） |
| PRE-10 | PASS | 三令牌分工核实（admin/codex/phone，role 仅由 bearer 决定）；QA 令牌独立且 .local 已 gitignore | 本文件 + .gitignore |
| PRE-11 | PASS | npm test 20/20（8.1s，HEAD 4a4171a）；web 构建基线后台执行中（结果回填） | existing-tests 基线 |
| PRE-12 | PASS | 本台账 + 缺陷账本 + runbook + 证据目录已建 | docs/mobile-native-*.md |

## DEV 开发条目

| ID | 状态 | 摘要 | 提交/证据 |
| --- | --- | --- | --- |
| DEV-01 | PASS | build-web.sh 加来源校验（HEAD≠固定提交即拒绝）；构建落盘 build-info.json（buildId=bridgeSha短+uiCommit短，含协议 revision）；许可证链已核（根 AGPL+vendor 分层+NOTICE） | 提交 S0 阶段；hub/web-dist/build-info.json |
| DEV-02 | PASS | 官方同状态截图 9 张（OCR+a11y 双证据）+ 源码全量盘点（壳结构/功能入口/状态层/服务装配/手机白名单，全部带 file:line）；未确认项 3 个留给行为验证 | docs/mobile-native-feature-inventory.md + .local/<run>/official-reference/ |
| DEV-03 | RUNNING | ①ws2 端点 4 测试过；②桥接网关 4 测试过（5cbef95）；③ws2 服务层+hub 集成 3 测试过（0b2dccc，npm test 30/30）；④候选页进行中（接续要点见下）；QA 会话+ake 触发在独占窗口执行 | test/ws2*+bridge-gateway |

**DEV-03④ 候选页接续要点（下一会话直接执行）**：
1. web/ 换成"桥接官方入口"包：vite resolve.alias 把 `#src/web-remote-control/*`、`@zcode/web` 指到官方检出源码（/tmp 检出不可作唯一来源——先把所需官方文件以 manifest 方式固定进本仓 vendor 或直接 import workspace 包）。
2. 页面入口 = 官方 WebRemoteControlEntryOptions 全端口注入：auth(复用官方 auth/contract + 本页登录门)/devices()→GET /v1/devices/token()→GET /v1/ws-ticket/connect(connection)→官方 WebRemoteControlTerminalTransport{relayWsUrl: `/ws2/terminal?token=...`, deviceSid:'hub-local', getToken}。
3. 配对成功后走官方 bootstrapPairedSession 逻辑（openWorkspaceBridge→workspace-bridge-open→ready→connectViaProtocol 页面自己的 ChannelClient+RemoteServiceAccess——**不再走 hub ChannelServer**：页面 ChannelClient 经 ws2 rpc-frame 直达 hub 网关 ChannelServer，等价于测试里的 pageClient）。
4. Root props 按 main.tsx:1582-1631 抄录：composerClientNamespace=`mobile:hub-local`、isWebRemoteControl 语义由 switcher 注入体现、supportsSettings=false、allowRemoteWorkspace=false、preferDirectoryBrowser。
5. 构建在官方工作区 workspace 内做（bridge-mobile 包），产物同步 hub/web-dist-candidate/，候选 hub 挂载该目录（ZCODE_HUB_WEB）。
6. 首个验收：候选页登录→设备页→桥开→读列表（官方 ProjectSidebar）→截图 OCR 对比官方基线。
| DEV-04 | TODO | 目标注册表 | - |
| DEV-05 | TODO | 工作区作用域 | - |
| DEV-06 | TODO | 生命周期与引用 | - |
| DEV-07 | TODO | 可观察性 | - |
| DEV-08 | TODO | 调度单元 | - |
| DEV-09 | TODO | 优先级与背压 | - |
| DEV-10 | TODO | 依赖和冲突 | - |
| DEV-11 | TODO | 服务适配契约 | - |
| DEV-12 | TODO | 实时会话同步 | - |
| DEV-13 | TODO | 原生页面装配 | - |
| DEV-14 | TODO | 输入与交互 | - |
| DEV-15 | TODO | 功能清单收口 | - |
| DEV-16 | TODO | 路由、持久化和恢复 | - |
| DEV-17 | TODO | 测试工程与证据 | - |
| DEV-18 | TODO | 可部署与回滚 | - |
| DEV-19 | TODO | 最终复核 | - |

## PW 用例台账

> 逐项记录，禁止按组打勾。`两者`条目需要 controlled + live-desktop 两条结果。
> 截图证据目录：`.local/mobile-native/<run-id>/PW-*/attempt-*`。
> 每条模板字段见主计划 8.1；此处状态表 + 证据索引。

### 5.1 登录与连接入口

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-A01 | TODO | 两者 | | |
| PW-A02 | TODO | 受控 | | |
| PW-A03 | TODO | 两者 | | |
| PW-A04 | TODO | 受控 | | |
| PW-A05 | TODO | 受控 | | |
| PW-A06 | TODO | 受控 | | |

### 5.2 设备、窗口与工作区

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-B01 | TODO | 两者 | | |
| PW-B02 | TODO | 受控 | | |
| PW-B03 | TODO | 受控 | | |
| PW-B04 | TODO | 受控 | | |
| PW-B05 | TODO | 受控 | | |
| PW-B06 | TODO | 两者 | | |
| PW-B07 | TODO | 受控 | | |
| PW-B08 | TODO | 受控 | | |

### 5.3 首页、会话导航与草稿

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-C01 | TODO | 两者 | | |
| PW-C02 | TODO | 两者 | | |
| PW-C03 | TODO | 受控 | | |
| PW-C04 | TODO | 两者 | | |
| PW-C05 | TODO | 受控 | | |
| PW-C06 | TODO | 受控 | | |
| PW-C07 | TODO | 受控 | | |
| PW-C08 | TODO | 受控 | | |

### 5.4 输入、发送与运行中操作

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-D01 | TODO | 两者 | | |
| PW-D02 | TODO | 受控 | | |
| PW-D03 | TODO | 受控 | | |
| PW-D04 | TODO | 受控 | | |
| PW-D05 | TODO | 两者 | | |
| PW-D06 | TODO | 受控 | | |
| PW-D07 | TODO | 受控 | | |
| PW-D08 | TODO | 受控 | | |
| PW-D09 | TODO | 受控 | | |
| PW-D10 | TODO | 两者 | | |

### 5.5 回答问题与审批

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-E01 | TODO | 受控 | | |
| PW-E02 | TODO | 受控 | | |
| PW-E03 | TODO | 受控 | | |
| PW-E04 | TODO | 受控 | | |
| PW-E05 | TODO | 受控 | | |
| PW-E06 | TODO | 受控 | | |
| PW-E07 | TODO | 真实 | | |

### 5.6 实时消息与内容

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-F01 | TODO | 两者 | | |
| PW-F02 | TODO | 受控 | | |
| PW-F03 | TODO | 受控 | | |
| PW-F04 | TODO | 受控 | | |
| PW-F05 | TODO | 受控 | | |
| PW-F06 | TODO | 受控 | | |
| PW-F07 | TODO | 受控 | | |

### 5.7 手机与 Codex 共用、优先级与隔离

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-G01 | TODO | 两者 | | |
| PW-G02 | TODO | 两者 | | |
| PW-G03 | TODO | 受控 | | |
| PW-G04 | TODO | 受控 | | |
| PW-G05 | TODO | 两者 | | |
| PW-G06 | TODO | 受控 | | |
| PW-G07 | TODO | 两者 | | |
| PW-G08 | TODO | 受控 | | |
| PW-G09 | TODO | 受控 | | |
| PW-G10 | TODO | 受控 | | |
| PW-G11 | TODO | 受控 | | |
| PW-G12 | TODO | 受控 | | |

### 5.8 断线、后台与恢复

| ID | 状态 | mode | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-H01 | TODO | 两者 | | |
| PW-H02 | TODO | 受控 | | |
| PW-H03 | TODO | 受控 | | |
| PW-H04 | TODO | 受控 | | |
| PW-H05 | TODO | 受控 | | |
| PW-H06 | TODO | 受控 | | |
| PW-H07 | TODO | 受控 | | |
| PW-H08 | TODO | 受控 | | |
| PW-H09 | TODO | 受控 | | |

### 5.9 页面效果与手机可操作性

| ID | 状态 | 摘要 | 证据 |
| --- | --- | --- | --- |
| PW-I01 | TODO | | |
| PW-I02 | TODO | | |
| PW-I03 | TODO | | |
| PW-I04 | TODO | | |
| PW-I05 | TODO | | |
| PW-I06 | TODO | | |
| PW-I07 | TODO | | |
| PW-I08 | TODO | | |
| PW-I09 | TODO | | |
| PW-I10 | TODO | | |

### 5.10 官方其他入口与兼容性

| ID | 状态 | 子用例 | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| PW-J01 | TODO | 待盘点拆分 | | |
| PW-J02 | TODO | 待盘点拆分 | | |
| PW-J03 | TODO | 待盘点拆分 | | |
| PW-J04 | TODO | 待盘点拆分 | | |
| PW-J05 | TODO | 待盘点拆分 | | |
| PW-J06 | TODO | - | | |
| PW-J07 | TODO | - | | |
| PW-J08 | TODO | - | | |

### PW-X 增补（DEV-02 盘点发现的官方入口）

| ID | 来源入口 | 状态 | 摘要 | 证据 |
| --- | --- | --- | --- | --- |
| （待 DEV-02 生成） | | | | |
