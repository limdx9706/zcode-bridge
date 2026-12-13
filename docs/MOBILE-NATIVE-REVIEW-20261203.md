# 原生手机远控：安装核对与静态代码 Review

日期：2026-12-03，Asia/Shanghai。

执行会话：`sess_61e9be8b-aae9-466a-a822-e4a831690d34`。

审查基线：`fb21261a11f265c7d60600d67e29c2ad851e8404`；相对上轮计划提交 `4a4171a` 的新增代码。

下一步：[修复与接续计划](MOBILE-NATIVE-NEXT-PLAN.md)、[给 ZCode 的接续 prompt](MOBILE-NATIVE-NEXT-PROMPT.md)。

## 1. 结论

**原生手机端尚未完成，也没有安装上线。** 当前成果是 S0 和 DEV-03 的部分网关基础；原生候选页仍未接线，DEV-04～19 尚未实施，85 项 PW 台账均为 TODO。

ZCode 最后一条消息明确写着“DEV-03④进行中”，属于阶段性汇报，不能视为原任务完成。其“30/30通过”是该会话报告的历史结果，本轮没有重跑，也不能将其等同于真实原生页面与桌面全链路通过。

本轮仅进行：读取会话、Git/源码/已有证据检查、本机安装文件及依赖路径盘点、SSH 读取容器元数据/运行文件哈希/Nginx 配置/资源状态。没有运行 npm test、构建、浏览器、协议探针、业务接口请求或模型对话，没有停止/重启服务，没有修改应用源码。

## 2. 安装与部署状态

| 对象 | 核对结果 | 含义 |
| --- | --- | --- |
| 仓库 | HEAD `fb21261`，审查开始时干净；已有 ws2、gateway、测试和实施文档 | 开发成果已提交，不代表已安装 |
| 手机页面源码 | `git diff 4a4171a..fb21261 -- web/src` 为空 | 仍为原先的列表＋轮询聊天页面，官方 Root 尚未接入 |
| 仓库构建元数据 | buildId `361e83b74dc8-uia4b44451`，早于网关提交 | 只能说明已有简化页面构建记录，不能代表新网关或原生候选页面 |
| 全局 CLI | `/usr/local/bin/zcode-bridge` 指向 `/usr/local/lib/node_modules/zcode-bridge`，版本 0.3.0 | 既有 CLI 已安装；本轮新增协议导出尚未同步到全局包 |
| 全局包内容 | lib/bridge、lib/session-service 与仓库相同；vendor/protocol 与仓库不同 | 不可只凭同为 0.3.0 推定安装内容一致 |
| Codex MCP | 配置直接引用仓库 `mcp/server.mjs` | 与全局 CLI 是不同入口；新增 hub 模块不会因此自动装进服务器 |
| 生产容器 | `zcode-bridge-hub` running，Docker 健康元数据为 healthy；镜像创建于本轮改造前 | 这里只确认进程及容器健康元数据，没有主动业务测试 |
| 服务器和运行镜像 | server/upstream 哈希仍为旧版；无 ws2-service/gateway 文件，无 build-info | 新网关未部署，当前线上行为仍是旧版 |
| 候选 hub | 本机 18791 未发现监听，候选 PID 文件不存在 | 当前未运行候选，不存在由本轮启动的第二个上游 |

生产镜像 ID：`sha256:9ceb308269b9c51bff15c263d587ce38c6d0b12257fddef6ce9604e9e729be70`。

被动盘点摘要：`.local/mobile-native/review-20261203-fb21261/inventory.json`。其中保存源码与生产文件哈希，不包含令牌。

## 3. 代码发现

以下是静态调用链推导，没有宣称动态复现。P1 项需在继续候选页面接线前修复；P2 项需在完整原生体验验收前收口。

### REV-01 · P1 · 新入口读取了 Upstream 不存在的 connected 属性

- 位置：`hub/server.mjs:223-238`、`hub/server.mjs:267`；定义见 `hub/upstream.mjs:12-46`。
- `Upstream` 保存 `state.connected`，没有 `connected` getter，也没有在实例上赋值 connected。新设备接口和 ws2 上游入口却读 `up.connected` / `upstream.connected`。
- 结果：真实上游即使已经建立，设备接口仍返回空设备，ws2 的 getUpstream 仍返回 null，pairStatus 持续 waiting，workspaceTarget 为空。候选页无法进入可用桥。
- 现有 service 测试传入 `{ connected: true, ... }` 的普通对象，绕过了真实 Upstream 形状，因此没有覆盖该问题。
- 修复：为所有调用提供统一的只读连接快照/接口，来源于真实 relay 状态和代际；HTTP 设备、ticket、ws2 必须消费同一事实。不要只给测试替身添加属性。

### REV-02 · P1 · 网关将真实 ChannelClient 一律判为断线

- 位置：`hub/bridge-gateway.mjs:62-64`；生产对象由 `hub/upstream.mjs:30-31` 返回。
- `getClient()` 返回 vendored 官方 ChannelClient。该类只有 RPC、事件和 dispose 等接口，没有 connected 属性。已静态检查实际 vendor 导出别名 Jn，而非仅依据另一版本的 TS 声明。
- 结果：修好 REV-01 后，页面第一次方法调用仍会在此抛出 `upstream disconnected`；事件监听也走相同门禁。
- 测试在 `test/bridge-gateway.test.mjs:78-79` 等位置手工包了 `{connected:true,getChannel:...}`，与真实返回值不一致。
- 修复：把连接有效性与 ChannelClient 分开，使用持有者返回的已校验 lease/代际；通道对象只按真实接口使用。下一轮验证必须覆盖实际 Upstream→实际 ChannelClient 形状。

### REV-03 · P1 · Initialize 在 bridge-ready 前发出，与官方页面建链顺序不匹配

- 位置：`hub/bridge-gateway.mjs:57`、`hub/ws2-service.mjs:93-109`。
- 构造 ChannelServer 会立即发 Initialize；此时业务层尚未发 workspace-bridge-ready。官方页面在收到 ready 后才创建 acknowledged adapter，并设置 pendingRelayProtocol（官方 `packages/web/src/main.tsx:1447-1507`）。此前收到的原始帧没有对应接收者。
- 当前网关没有在页面就绪时重放 Initialize 的显式路径。单元测试先造 pageAdapter/pageClient 再创建 gateway（`test/bridge-gateway.test.mjs:66-81`），与真正页面时序相反。
- 结果：真实页面可能永远等待 ChannelClient 初始化，随后以恢复/超时表现出来；内存接线测试不能证明这一顺序可用。
- 修复：使用 ChannelServer 的 deferInit/ready 边界或等价显式激活；先确认桥身份和 ready 交付，再允许初始化帧。处理重连和 ACK 丢失时仍沿原 adapter 去重，不能靠固定 sleep。

### REV-04 · P1 · 只终结 RPC 帧，未终结 V4 客户端身份与订阅所有权

- 位置：`hub/bridge-gateway.mjs:69-71`；已有上游握手见 `vendor/.../protocol.mjs:131-140`。
- hub 在建立唯一上游时已经完成 V4 hello/initialize。新网关把浏览器的 hello/initialize 原样转交同一上游连接。浏览器通常有自己的 clientId。
- 桌面会拒绝同连接更换 clientId：官方 `zcodeAgentConnectionScope.ts:732-739` 检查 `boundClientId`；本轮也在**已安装 App 的 app.asar** 静态确认相同 `fault.connection.clientChanged` 代码，未运行应用测试。
- 即使把 clientId 改成同一个字符串，桌面 V4 订阅仍按工作区/topic/connectionId 判断所有权；不同下游直接 subscribe/unsubscribe 可能替换或释放同一上游 topic。RPC 请求 ID 能区分，并不等于这些业务身份已隔离。
- 修复：在 hub 建业务级会话代理/订阅 broker：下游有独立握手事实、订阅 ID、引用和事件路由，上游只有一个合法客户端。明确定义 flowState、dispose、snapshot、命令查询的归属。不得用暴露 hub clientId 或增加第二上游作为捷径。

### REV-05 · P1 · 新手机 RPC 绕过 Codex 优先调度

- 位置：`hub/bridge-gateway.mjs:70`；原调度入口 `hub/server.mjs:75-80`、`hub/upstream.mjs:100-120`。
- 旧 HTTP 业务经过 Upstream.call 排序；新网关直接调用上游 channel.call。手机发消息、读大历史、切模型等请求不会进入同一个优先级/临界区调度。
- 同时，旧队列仍对整个业务任务 await，模型回复等待可能持有执行位。两条路径并存无法满足“Codex最高优先级”。
- 修复：把手机网关与 Codex 统一到同一个按目标、代际管理的调度入口，拆开命令提交、等待和订阅。维持 ACK/心跳活性，并保留对 Codex 依赖回答的优先级继承。

### REV-06 · P1 · 原生探针不可启动，且修正导入后仍会破坏测试连接

- 位置：`tools/native-probe.mjs:17`、`:37`、`:61-78`；操作说明 `docs/mobile-native-runbook.md:99-130`。
- nativeRequest 从 runtime.mjs 导入，但 runtime 只导出 createRelay。真正导出在 `vendor/codex-mobile-bridge/renderer.mjs`。这是模块链接阶段错误，snapshot/raw/snooze/resolve 都不能启动。
- 修正导入后，snapshot 在新 environment 中未 attach 就调 detail，会走 renderer 的 detached 分支，拿不到所需 pending snapshot；resolve 也没有先取得所需 attachment。snooze 是 `sendConversationCommandV4` 的命令类型，不是 agent 的同名服务方法；动态 Proxy 的 typeof 检查不能证明远端支持该方法。
- 即便修好这些，探针每次仍 withRelay 直连。runbook 在候选 hub 已运行时调用它，只停生产 hub 并不能避免它踢掉**候选** hub。观察 pending 的操作会破坏自己正要验证的页面。
- 修复：探针默认且强制使用候选 hub 的同一受管连接；snapshot/snooze/resolve 通过 broker 和原生命令封装，写操作限 QA 目标。若保留 direct 救援，必须同时确认生产和候选均未占槽，并与正式验收完全隔离。

### REV-07 · P1 · 自写 WebSocket 接收与发送未形成内存边界

- 位置：`hub/ws2.mjs:59-84`、`:104-110`、`:38-43`。
- 分片接收只在最终 FIN 之后拼接整包，再到 #onText 检查 1 MiB；未维护累计分片字节数。连续分片可以在拒绝前持续占用内存。
- 发送始终调用 socket.write 并返回 true，不观察 writableLength、不限制待发送字节，也没有 drain 调度。慢手机的持续消息会在共享 hub 累积；这不仅影响手机，也会影响 Codex。
- gateway.measureFrameBytes 还漏算真正 send 时添加的 server_ts（`bridge-gateway.mjs:47` 对照 `ws2.mjs:194`），接近边界的合法帧可能被静默拒绝，进入长时间重放/降级。
- 修复：优先采用锁定的成熟 WebSocket 实现；如保留自写实现，按读入过程限制总字节、控制分片和控制帧，发送有严格水位、drain 与超限策略。计量和最终发送使用同一个序列化结果。不要以单元测试里的小消息代表容量保护。

### REV-08 · P2 · 手机服务白名单漏掉官方的按方法补充暴露

- 位置：`hub/bridge-gateway.mjs:15-28`。
- 网关只复制了官方大集合，没有覆盖同文件后续按 attachment 补发的服务。官方 `windowHostAttachmentRpcPolicy.ts:206-213` 明确开放 GenUi.listState 的只读子集，候选却不注册该通道。
- 官方 SessionPane 在发送前读取 listState（`:3985-3997`）。缺失时会等待通道错误并退化为无 widget 上下文；它有 catch，所以不能把这个问题描述成“必然完全无法发送”。本地 Highspeed 的五个受限方法也应按能力补齐。
- 修复：根据完整暴露策略生成或维护“通道＋方法＋scope”清单，补允许的方法，拒绝其他方法；不能为了修一个只读调用而把整通道开放。

## 4. 未完成范围与证据缺口

- 原生候选页、设备/目标注册、远程工作区、引用生命周期、调度、命令对账、路由恢复和完整功能尚未完成；这些是计划中未做工作，不伪装成本次新引入的回归。
- PRE-08 被写为 PASS，但原生 QA 问题触发仍留到后续；PRE-11 行仍写构建结果回填。下一轮应拆开已完成的环境盘点和仍未完成的行为门禁。
- OCR 工具可辅助文字、坐标和像素读取，不能单独证明“截图实际查看”及完整视觉效果。现有 9 张基线可保留，但不能单凭 OCR 给 PW-I 视觉项 PASS。
- 本机 Playwright/Chrome 路径存在；测试工程尚未项目化锁定，源 UI 仍依赖 `/private/tmp` 缓存。build-web.sh 只校验 HEAD，不校验所用源码/锁文件的未提交改动，且 install 未冻结锁文件，不能认定已可重现。
- 生产 Nginx 配置仍为 `Connection ""`，未转发 WebSocket Upgrade。上线新 ws2 前必须准备该站点的专用 Upgrade 配置；当前无需为了 review 改线上。
- 服务器系统盘约 2.2 GiB 可用、95% 使用率，swap 已满；下一轮继续本机构建，发布前再核算资源，不做全局 Docker 清理。

## 5. 本轮已完成的环境准备

- 固定 review 基线与本地/全局/生产文件的哈希，确认没有把仓库提交误认成运行版本。
- 确认候选端口未被占用、无候选 PID 遗留；没有启动上游。
- 确认 Node 22/26、Chrome、已有 Playwright 模块及 OCR 二进制路径存在；核对 QA 配置和凭据文件为 0600，只读检查未输出凭据。
- 保存被动 inventory，并为下一轮列出“环境已具备”和“必须修复才能开始真实切片”的门禁。
- 未安装/升级软件，未修改全局配置、代理、Nginx 或服务状态；无需把本轮盘点记成一次环境安装。

本轮不能给新实现“测试通过”结论。下一轮应先修 REV-01～07，再用真实类和官方页面实际顺序完成兼容切片，之后才继续铺开原计划。
