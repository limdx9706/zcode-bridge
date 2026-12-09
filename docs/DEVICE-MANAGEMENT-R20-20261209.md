# R20：设备命名与 MCP 多设备操作开发规格

日期：2026-12-09。基线：3561c44 / 0.8.4。本文由 Codex 完成分析和产品、接口、存储及验证决策，ZCode 按规格实现。实现版本 0.9.0；本次不部署、不打 tag、不改现有 MCP 客户端配置，不向其他真实设备发送测试消息。

## 1. 目标与已验证事实

用户需要辨认三台电脑并随时从 MCP 选择、读取和发送消息。设备名是 bridge 提供的别名，不修改操作系统主机名、官方 ZCode 账号名或官方服务的设备名称。

Codex 已通过现网 MCP 对三台在线设备分别执行 list_sessions；两台 Windows 又各 read_session 一条，Mac 的原开发会话已 read_session。均成功：

| MID | 系统／会话样本 | 会话总数 |
|---|---|---|
| 4642f753-e6b8-4ee2-9835-644090494251 | Windows，C:\\Users\\admin\\Desktop\\xiaozhen_standalone | 23 |
| a7dbdc41-1f1b-4014-9865-59c2265eece9 | Mac，原 zcodebr 开发会话 | 186 |
| f792332f-09da-4e47-b7ad-20dad2708f3a | Windows，D:\\求职搭子_模块化重建项目 | 109 |

另有 MID 273c55d8-837a-445a-bc75-ad0c9318feb3 的离线记录，保留，不擅自删除。三台实际名称由用户后续命名，不能按工作区猜命名。

现存缺口与本地证据：

1. [hub/server.mjs](../hub/server.mjs) 的 listDevices 以 relay name → creds.name 回退；[bin/zcode-remote.mjs](../bin/zcode-remote.mjs) 的 pushToHub 传 auth.name，因此设备展示可能变成账号名。autoRegisterDevice 又把设备名写进 creds.name，而 [hub/target-store.mjs](../hub/target-store.mjs) 的 identityOfCredentials 用 provider:name 构成账号命名空间，两种 name 语义混在一起。
2. [lib/bridge.mjs](../lib/bridge.mjs) runDirect 只连 loadLink；其他设备报 device-requires-hub；direct list_devices 还需要建 WS，不能完成账号级发现。账号设备只读发现已经存在于 [protocol.mjs](../vendor/codex-mobile-bridge/zcode-official/protocol.mjs) 的 probeRelayDevices，无需发明官方新 API。
3. runHub 的环境默认 ZCODE_HUB_DEVICE 被带入 wait 请求，省略 device 也可能与句柄目标冲突。direct 句柄没有完整目标，wait 在当前 loadLink 上连接，扩大为多设备后会串目标。
4. direct 所有操作共用单个 tail，长 wait 会挡住另一台设备。相同 MID 多个在线 SID 时 hub pickTarget 会任意取已连接／首条窗口，读写目标不够明确。
5. mcp-config --client 的 fields 没带 device，生成的实际 entry.args 没有 --device；device 只出现在输出 env 摘要，--apply 不会生效。Codex 已运行只读预览复现。direct 又完全不读取该环境默认。
6. [web/src/remote/remoteSession.tsx](../web/src/remote/remoteSession.tsx) 使用官方设备页；已读构建依赖 `/tmp/zcode-web-build/repo/packages/web/src/web-remote-control/ui/webRemoteControlDeviceListPage.tsx`，其 props 没有 rename 扩展点。本项目添加管理入口，不改官方依赖或外部 fork。

分析阶段相关现有测试：`node --test test/multi-target.test.mjs test/bridge.test.mjs test/mcp-config.test.mjs`，42/42，通过，日志 `/tmp/zbridge-r20-analysis-tests.log`。这些通过不代表上述新增能力已实现。

## 2. R20-A：身份和名字模型

区分三层：账号命名空间 accountId、物理设备 deviceMid、窗口连接 deviceSid。路由目标仍为原 target ref；别名永远不参与身份、路由和句柄绑定。

新增共享 `lib/device-directory.mjs`（发现结果规范化、标识解析、名称规则）及 `lib/device-metadata.mjs`（持久存储）。Hub 和 direct 共用算法，网络／凭据获取由各自适配器注入。不要在 bridge、server、CLI 三处各写一套解析。

新增稳定公开 device_ref：`dev_` 加 SHA-256(JSON.stringify([accountId, deviceMid])) 的完整十六进制串；连接仍用 SID。device 接受 device_ref、完整 MID 或完整 SID，不按名称或短码查找。同一标识命中多个账号或 MID 时返回 device-ambiguous，给候选 device_ref/MID/SID/display_name，让 agent 指定完整目标；绝不任选。

存储文件：Hub `${DATA_DIR}/device-metadata.json`，direct `${home()}/device-metadata.json`。version=1，devices以device_ref为键，值 `{accountId, deviceMid, alias, revision, updatedAt}`。alias可为null；从未保存的设备回执revision=0，首次成功写入为1，此后递增，相同alias重复写入为幂等、revision不变。别名按账号+MID，因此重开窗口／换SID继续沿用；不同账号隔离。

metadata的canonical accountId用provider与JWT中的稳定账号字段：优先非空user_id，其次非空sub（仅接受字符串或安全整数），编码为JSON元组避免分隔符碰撞。Codex已只输出字段类型核对本机凭据：zai_cn存在字符串user_id/sub且相等，未输出认证值。JWT字段仅用于命名空间分隔，不代替relay的真正认证／归属检查。缺少这两个字段的旧凭据回退现有legacy accountId，标account_identity_source=legacy，不把不同未知账号按设备名合并。

target-store已有provider:name ref不改、不重写operations.target；新metadata使用canonical accountId，避免刷新令牌／改账号显示名导致别名丢失。修正自动登记：复制默认凭据的账号name，设备原名单独记录，不再让设备名污染账号身份。已有自动登记条目的canonical accountId从其自身JWT计算，与默认账号同稳定ID时共享MID别名，旧ref保留。同账号同SID的旧重复target在目录去重，优先默认ref、其次已连接ref、再登记顺序，旧句柄仍走原ref。不同账号同MID不合并；无法可靠关联的旧凭据不猜迁移。测试覆盖旧自动登记、JWT刷新及账号改显示名。

名称显示顺序：非空 alias → relay 设备原名 → 已保存官方链接的 name 参数（必须该 MID 对应）→ `设备 <MID前8位>`。不回退 auth.name/creds.name。对外每行加 `device_ref, alias, original_name, display_name, name_source`；保留 `meta.name=display_name` 兼容官方页面。版本与在线状态独立于命名。

名称输入：先拒绝原始输入里的控制字符（含换行、DEL、C1）和双向文字控制字符，再trim，按Unicode码点计数1–64；允许中文、emoji、常见标点。trim后空串表示清除alias，显示原名；不接受null／非字符串。允许多台重名；UI同时显示MID短码，不将重名自动改成别的名称。所有渲染当作纯文本，禁止HTML插入。

原子持久化：目录0700、文件0600；随机临时文件＋rename，出错清理临时文件。本地不同 CLI 进程共享文件，必须有跨进程短写锁，锁内重新读文件后改写，不能用进程启动缓存覆盖其他设备更新。锁等待上限5秒，超时 metadata-busy；损坏文件 metadata-corrupt，原文件保留，不静默清空。Hub 同样复用此存储。支持 if_revision 乐观锁，冲突返回 metadata-conflict 和当前值；未带则最后一次成功写入生效。

锁用相邻`.lock`目录原子mkdir，owner记录PID和创建时间；释放只删本次owner。崩溃遗留锁仅在同机PID已不存在时回收，不能单凭等待超时删活锁；owner尚未写完时等短暂初始化，缺owner且超过30秒才回收。等待用异步定时，不阻塞MCP事件循环。改名写入失败返回metadata-write-failed，不能提前显示成功。if_revision为非负安全整数；错误状态码400参数错误／404设备不存在／409歧义或冲突／503锁忙／500存储损坏或写失败，客户端保留结构化错误码与当前revision。

## 3. R20-B：重命名接口、权限与作用域

新增 MCP `zcode_rename_device({device: string, name: string, if_revision?: integer>=0})`；device 必填（不从默认设备推断），空 name 清除别名，返回 `{ok, scope, device: {device_ref, device_mid, alias, original_name, display_name, revision}}`。rename 仅改 metadata，不重新配对、不连接 WS、不停止会话、不触发模型。

Hub HTTP：`POST /v1/devices/rename`，相同 body；已认证 codex / phone / admin 均可操作本 hub 管理的设备，沿用现有 bearer 权限模型，不要求 MCP 暴露管理 token。未认证401；不在可访问账号内404 device-not-found；离线但已登记设备允许命名；仅账号发现且尚未登记的设备通过只读归属核实后可建 metadata，不为 rename 自动建立上游。未知设备且探测失败不得凭任意 MID 建记录。禁止日志泄露凭据。

direct：同一工具改本机文件，scope=local；hub scope=hub。同一 hub 的各 MCP/CLI/手机共享别名，不同 hub 和不同本机直连的别名彼此独立。不会自动覆盖／同步其他模式的名字，文档与工具说明明确此作用域。

CLI：`rename-device --device <ID> --name <名称> [--if-revision N] [--transport ...]`；清除用 `--name ''`。严格校验未知参数，stdout 保持结构化结果。不动登录文件里的 name/link。

## 4. R20-C：设备选择规则与回执

新增 MCP `zcode_select_device({device: string})`：验证目标后只更改当前 createBridge 实例的默认目标，返回 scope=mcp-instance 及规范目标身份；不修改 Hub 全局默认、不影响其他 MCP 客户端／手机、不写本机永久配置。元数据与选择这两类工具不占 WS 执行队列。同 MID 多窗口时 select MID 保持物理设备选择，后续操作仍检查歧义；select SID 则绑定该窗口。

普通会话调用优先级固定为：本次显式 device → 本 MCP 实例 select 结果 → 启动配置 device → 既有 transport 默认目标。保留 ZCODE_HUB_DEVICE；新增通用 ZCODE_DEVICE，二者同时配置以 ZCODE_DEVICE 为准；CLI --device 显式优先。`mcp --device` 写入桥启动默认，同时支持 hub/direct。显式目标无效、离线、登录过期或发现失败不回落其他设备，也不切换 transport。

每次调用开始就快照所选目标，长调用执行中其他请求 select 不改变已有请求目标。list_devices 始终列完整当前可访问设备，并标 `is_selected`；保留 is_default 表示 transport 原默认，不能混淆。status 返回实际 selected 及 capabilities：deviceSelection/deviceRename/processDeviceSelection 等，旧字段保持兼容。

select调用用独立短队列按调用顺序处理，校验成功后才提交实例状态；失败不改原选择。不能进入会话长等待队列。调用方await select后发起的新调用使用新选择，已开始的调用保留自己的快照。

Hub按canonical accountId去重各套已登记账号凭据，每个账号各探测一次并合并完整账号列表，不只探测默认账号的兄弟设备；direct只发现当前本机登录账号。部分账号发现失败保留其已登记行并标discovery_status/error，禁止把失败当作“没有设备／已经离线”。有效在线证据来自成功探测；未知状态标online_state=unknown，不据此选窗口或发送。老online布尔字段兼容保留，未知状态不能冒充本次探测确认在线，UI管理列表优先展示online_state。

所有会话类回执（list/read/send/create/models/resolve/stop/archive/pin，含业务错误）附实际解析的 device 对象，至少含 device_ref/device_mid/device_sid/display_name；未成功解析时只附 requested_device，不能伪造实际目标。列表会话 ID 与 workspace 均来自所选桌面。Windows 工作区当作远端不透明字符串，不经 Mac path.resolve 或本机 SQLite 查找。跨设备同 session_id、同工作区字符串也必须隔离，禁止自动在其他设备搜索会话后改投。

窗口策略：显式 SID 精确定位，离线就报 device-offline，不自动换窗口。物理设备只有一个在线窗口则选它；多个在线窗口的普通操作返回 device-window-ambiguous，列 candidates（SID、可得窗口信息），agent 再显式选 SID；没有在线窗口则 device-offline。元数据 rename 不需要选窗口；list_devices/status 不因多窗口拒绝列举。默认旧 API 未显式选择设备且仍有已登记默认 ref 时继续沿用该精确 ref，保持旧行为。

Hub 新增 `/v1/devices/resolve?device=...` 只读解析接口，认证同 list_devices，返回目标与候选，不建立 WS。供客户端 select 及发送前目标规范化，不新增服务器端全局“当前设备”。发现/选择不要自动抢占连接。

共享解析器明确区分用途：metadata/list/select/resolve只解析账号+物理设备，可返回全部connections，不要求唯一在线窗口；session操作才要求唯一窗口；wait只读取operation快照。已核实归属的离线设备可以select（便于先查看它的状态），但后续会话操作仍报device-offline。resolve回执为`{ok, device, connections, selected_sid: string|null}`，多窗口时selected_sid=null而非任意首条；会话路由据此产生device-window-ambiguous。未知device_ref不允许回退按字符串当MID再次猜测。

## 5. R20-D：本地 direct 无服务器多设备

利用 loadAuth 当前账号 JWT 调 probeRelayDevices，列表不再必须 loadLink 或建 WS；只要已有有效 auth 即可发现账号内所有设备。legacy config.link 继续作为未指定设备时的默认；无默认链接但账号只有一台在线设备可选它，多台时返回 device-selection-required 并列候选，不能偷偷取第一台。

明确选中的远端设备：只在账号列表验证 SID+MID 成功后合成官方远控 URL，交给现有 withRelay；这个路径不调用限制“必须本机”的 localLink。保留 login/saveLink 的原本机链接校验，不能全局删掉它。重命名已知离线设备可利用此前已核实归属的 metadata；连接／发送仍必须有当前归属核验。JWT过期明确 auth-required，不把错误吞成空设备列表。

探测失败和确实没有设备必须区分；有缓存时可以附 known_devices 供诊断，但不能把过期缓存当在线证明，也不能据此向未核实目标发送。缓存仅含非敏感设备字段，按账号隔离。

direct 队列由全桥单 tail 改为按 account+MID+SID 的队列：同一目标操作仍串行，A wait 不阻塞 B 读写；list/select/rename 不排到长 wait 后。取消桥必须取消所有等待、释放所有连接，不能取消桌面执行或遗留 waiter。direct 不承诺与其他进程／hub 同时占用同一桌面的单终端名额；terminal-replaced 明确返回且不反抢，不自动由 hub 改 direct。不同设备并发不受这项限制。

## 6. R20-E：等待句柄与并发安全

send/create 受理时把完整 target 快照写入 operation（transport、accountId、device_ref、MID、SID；不含 JWT）；direct 和 hub 都要做，注册幂等键至少 target+session_id+input_id。沿用已有 target ref 字段避免破坏 hub 历史句柄。

具体落盘用新增`target_snapshot`字段装上述对象，已有`target`字符串语义不变；旧Hub句柄可从target对应存储项恢复snapshot，不能通过当前默认恢复。显式wait核对snapshot的账号+MID（以及指定SID），不要仅因两个兼容legacy ref不同就报mismatch。

`zcode_wait` 无本次显式 device 时**完全按句柄目标**连接；忽略进程 select、启动 --device、ZCODE_DEVICE/ZCODE_HUB_DEVICE 及后来改变的 legacy link。显式 device 只用于核对：MID/device_ref 与句柄物理设备一致即可，SID 必须一致；不可通过“当前窗口选择”把旧句柄迁至新 SID。A发任务→切B→wait A，必须继续等A。

direct 先查句柄，再建对应 relay；不能先连当前默认设备。跨 CLI 进程／MCP重启后仍可读落盘句柄，SID已失效时返回可解释的 unknown／目标不可达并保留句柄，不改投新窗口、不重发、不报告completed。旧 direct 无 target 句柄仅在能证明原绑定时继续，否则 operation-target-unknown，提示查看原会话；不能按当前默认猜测。

保持0.8.4后台任务跨自动续接、权威完成判据、3小时等待预算、HTTP分片、取消等待不停止任务等全部行为。tasks 扩展和 operationStatus 的设备身份也要一致。后台停留期间改名不影响句柄，只更新对外展示名。

## 7. R20-F：手机页命名入口

新增本项目 `web/src/pages/DeviceNameManager.tsx`，保持官方 DeviceListPage 与连接选择弹层。通过本地包装组件在设备页提供独立“管理设备名称”按钮和管理对话框；不改 `/tmp` 依赖、不提交外部 fork、不做 DOM 注入。管理按钮设在底部安全区固定工具条，包装样式为官方 main 增加足够底部 padding，避免覆盖列表末项；设备页以外不显示。

对话框列全部设备（在线和离线），每行显示 display_name、MID前8位、在线状态及“重命名”。编辑框展示 alias，placeholder 为原名；按钮保存、取消、恢复原名（清除alias）；保存带 if_revision。保存中禁重复，失败保留输入并明确错误，冲突展示当前名字让用户重新提交；取消无写入。成功后刷新官方设备列表，使列表/连接弹层/切换设备名来自同一 display_name；已建立连接和草稿不得丢失。

支持390px手机及桌面宽度、触摸目标、键盘焦点管理、Escape关闭、输入label、错误role=alert，中英文随现有locale。管理列表重名靠短码辨认；不同账号同短码时可展开完整标识。错误/空列表下提供刷新，不展示编造设备。

## 8. R20-G：配置、安装与兼容

mcp-config 各格式、四 harness 的 --client 预览/--apply 均把 --device 作为 MCP启动 args 的真实一部分；ZCODE_REMOTE_HOME 同样必须真实生效（可使用已支持的env合并，保持其他env）；不能只输出 env 摘要。预览和apply结果一致，幂等、备份、保留用户其他键与注释。测试在临时HOME操作，不修改用户实际配置。

Hub 新 capabilities 做能力预检，老 hub 的重命名／新选择语义返回 hub-upgrade-required，不得因旧 hub 忽略字段而误操作默认设备。本轮发布0.9.0并对齐全部版本源/lock；旧工具名、MID/SID参数、legacy config与targets/operations文件保持兼容。新格式以增量文件为主；不让0.8.4回滚损坏旧配对数据。新增metadata文件旧版忽略即可。

能力位具体为deviceRename=true、deviceRoutingV2=true；processDeviceSelection由本机bridge对外声明。新增工具及device_ref的调用必须检查对应能力，不能用旧deviceSelection=true当成V2支持；原MID/SID旧客户端保持既有可用路径。新客户端使用新窗口歧义语义时要求deviceRoutingV2，未升级Hub明确拒绝。

文件职责与改动范围：新增上述两个lib模块和DeviceNameManager；修改lib/bridge.mjs（适配和实例选择/队列）、lib/execution-wait.mjs与lib/session-service.mjs（目标快照及幂等）、hub/server.mjs（发现/解析/命名API与回执）、hub/target-store.mjs（仅必要的账号元信息兼容，不重写旧ref）、mcp/tools.mjs与server/tasks适配（schema/指引/回执）、bin入口和lib/mcp-config.mjs（真实配置）、web/api/ports/remoteSession（命名与刷新）、相关test及文档版本源。现有terminal/protocol连接握手复用；不修改协议包或上游官方UI源码。需要超出上述架构范围时先报具体阻塞，不自行改产品决定。

更新README中英、CLI help、MCP inputSchema/descriptions/server instructions及仓库skill，写清先list→按名字辨认→用ID select或逐次device→send→wait（wait按句柄）；名字不作为路由参数。全量检查旧“direct只支持本机”的说明并更新到最终口径，不能留下互相矛盾的指导。不覆盖用户 `docs/EXECUTOR-ABSORPTION-PLAN.md`。

## 9. 必须提交的行为证据

按功能分小提交；先补能复现缺口的行为测试，再实现。不要通过复制源码字符串断言充数。

| 编号 | 必须通过的验收 |
|---|---|
| T01 | alias设置/清除/中文emoji/边界长度/非法字符；重名不参与路由 |
| T02 | Hub重启、direct新进程后名称保持；更新配对、JWT轮换、SID变化不覆盖alias |
| T03 | 两账号同MID隔离；旧自动登记name语义兼容；任何rename不改变target ref或默认顺序 |
| T04 | 并行CLI修改不同设备无丢更新；同设备if_revision冲突；损坏/写失败/锁超时不损文件 |
| T05 | Hub与direct分别覆盖三设备list→read→send→wait，独立marker，另两台发送计数为0 |
| T06 | 显式device/进程选择/启动配置/legacy默认优先级；两bridge实例互不影响；无效目标不回默认 |
| T07 | direct发现不用WS；无saved link仍能list；离线、过期JWT、探测失败、账号外目标分别明确结果 |
| T08 | 同MID多在线SID歧义；显式SID不漂移；仅一个在线窗口可选；元数据操作无窗口歧义 |
| T09 | A发→切B→wait A；错误显式B报mismatch；MID核对不受新窗口影响；跨进程等待和旧句柄保守处理 |
| T10 | A长wait期间B读发可完成；改名/选择立即可用；同目标不互踢；EOF释放且桌面执行继续 |
| T11 | 同session_id和同workspace的A/B隔离，Windows路径原样透传，读错设备不自动改投 |
| T12 | codex/phone/admin命名权限、未认证拒绝、旧hub能力拒绝；名字含HTML不执行；无凭据泄漏 |
| T13 | 四harness临时配置真实启动args/env含device与home；预览/apply一致、幂等、用户env和注释保留 |
| T14 | 真实stdio MCP initialize/tools/list含新工具，select→list/read及rename往返，不只测bridge内函数 |
| T15 | 手机真实点击管理→编辑→保存→刷新→恢复；取消/错误/冲突/离线命名；普通选设备和多窗口弹层仍正常 |
| T16 | R18/R19等待与升级既有测试通过，tasks扩展仍按原目标跟踪 |

验证顺序：受影响现有/新增测试 → UI build →受控PW新命名案例及B01/B02/B03/B08相关设备用例（核对实际case编号）→完整npm test一次。全量作为真实原生后台任务运行，等通知续接收尾，Codex用同一zcode_wait跟完整开发工作。不刷sleep探针、不发guide制造句柄、不把启动后台测试当完成。

现网本次只读已完成，不为了验证重命名随意改用户三台真机的名字，也不向其会话发消息。真实多设备发送用受控桌面＋真实stdio协议测试；报告必须区分受控与真实桌面。若需生产部署／跨终端真实发送另留清晰步骤，不能写成已实测。交付列每项需求、代码路径、提交、测试输出和未覆盖边界；不以测试数量代替功能结论。只更新仓库文档，不安装／升级本机环境；如意外涉及实质环境变动，同步桌面维护文档。

## 10. 交付（R20 实现，2026-12-09）

版本 0.9.0；提交序列（基线 451b8eb）：

| 提交 | 内容 |
|---|---|
| `14de26a` | R20-A：lib/device-directory.mjs（canonical accountId/device_ref/名称规则/宇宙构建/标识解析/窗口策略）+ lib/device-metadata.mjs（version=1 别名存储、revision、if_revision、.lock 目录锁、原子写）+ 单元 15 条 |
| `db647da` | R20-B/C hub：POST /v1/devices/rename、GET /v1/devices/resolve、canonical 账号分组探测、列表行新字段、resolveContext 走 R20 路由、会话回执附 device、wait 按 target_snapshot 核对、capabilities `deviceRename`/`deviceRoutingV2`、自动登记复用账号名；execution-wait register 幂等键按 target |
| `b3e8223` | R20-C/D/E direct：账号级发现（probeRelayDevices，无 link/无 WS）、选择优先级、zcode_select_device（实例短队列）、远端设备合成链接、按 (account,MID,SID) 队列、wait 先查句柄再连句柄目标、旧句柄保守处理、回执附 device；withRelay 透传 deps |
| `6f639fc` | R20-G：mcp-config 四 harness 的 --device 进 args、ZCODE_REMOTE_HOME 进 env（TOML inline/子表合并、幂等、注释保留）；CLI rename-device、mcp --device→ZCODE_DEVICE；MCP 新两工具 schema；hub select 回执 scope；版本五处 0.9.0；stdio e2e 扩到 15 工具 + select/rename 往返；controlled-stack addDevice 先登记夹具源（修 targetsSummary 预建上游缓存 fallback deps 的竞态） |
| `d0316ef` | R20-F：web/src/pages/DeviceNameManager.tsx（对话框 + 官方设备页包装：底部安全区工具条、全部设备含离线、alias 编辑/取消/恢复原名、if_revision、冲突展示当前名、role=alert、焦点圈/Escape、390px+桌面、中英文、纯文本渲染）；remoteSession 设备页接包装，改名后 refreshDevices 同源刷新 |
| `050735d` | 页面构建（buildId `d0316ef62c52-ui6ee88b61` == HEAD d0316ef；后续提交未改 web/ 源码，构建仍有效） |
| `15d132e` | PW-B09（T15）：真实点击 管理→编辑→保存→官方列表刷新→恢复原名；取消无写入；离线命名；冲突（后台 admin 改名）展示当前名并重提交；恢复后按在线卡片正常选设备开收标记会话 |
| `2f8619e` | README 中英多设备章节/工具表/0.9.0 能力要求；skill「Picking the machine」；受影响测试对齐（F3/F9 hub 桩版本与仓库版本解耦；OBS-03 回执关键键断言 + device 对象） |
| `8b9075b` | 修正：hub 传输 select 回执补 `scope=mcp-instance`（T14 断言依赖；290/290 全量在该工作树状态下运行） |

### T01–T16 证据（测试文件 → 结果）

| 编号 | 证据 |
|---|---|
| T01 | `test/device-metadata.test.mjs`：中文/emoji/64 码点接受、65/控制字符/双向控制/null/非字符串拒绝、空串=清除；`resolveInUniverse` 名称/短码不可查找（全等不命中） |
| T02 | 同文件「重启/换进程」「JWT 轮换/账号改名」；`device-routing.test.mjs`（hub restartHub + 重推凭据后 alias 保持）；`device-direct.test.mjs`（新 bridge 实例读同一文件） |
| T03 | 两账号同 MID 别名隔离（device-metadata + device-routing 跨账号歧义候选）；rename 不改 target ref/默认顺序（device-routing R20-B/T03 断言 refs 与默认会话不变） |
| T04 | 双 store 实例并行写无丢失、同设备 if_revision 冲突带当前值、损坏文件保留原文件、目录只读→metadata-write-failed、活锁 metadata-busy 不删活锁、崩溃/缺 owner 锁回收（device-metadata）；hub API 并行 rename（device-routing T04） |
| T05 | hub：`device-routing.test.mjs` T05（三台各自 list/read/send/wait、独立 marker、另两台发送计数 0、句柄 target_snapshot、C:\ 工作区透传）；direct：`device-direct.test.mjs` T05（真实夹具协议，list 不建 WS） |
| T06 | `device-direct.test.mjs` T06（显式>select>ZCODE_DEVICE>ZCODE_HUB_DEVICE>link 默认；两实例互不影响；无效目标 device-not-found 不回落）；`bridge.test.mjs` 设备选择（env/参数进 hub 查询与请求体） |
| T07 | `device-direct.test.mjs` T07（无 link 可 list；单在线自动选；多台 device-selection-required；全离线 device-offline；过期 JWT auth-required 不触网；探测失败 discovery_status/error+known_devices 缓存无敏感字段；账号外 device-not-found） |
| T08 | 同 MID 双在线窗口：hub `device-routing.test.mjs` T08（列表合并 connections、会话操作 device-window-ambiguous 列候选、显式 SID 精确、resolve 多窗口 selected_sid=null、rename 无窗口要求、离线 SID device-offline）+ `device-direct.test.mjs` T08 |
| T09 | `device-direct.test.mjs` T09（A 发→select B→wait A 完成；显式 B mismatch；MID/ref 核对通过；新实例跨进程续等忽略环境默认；无快照旧句柄有 link 按 link 证明、无 link operation-target-unknown）+ hub wait target_snapshot 核对（device-routing T05 快照断言） |
| T10 | `device-direct.test.mjs` T10（A 长 wait 期间 B 读/发完成、rename/select 立即用、同目标串行、close 取消等待不取消已受理执行） |
| T11 | `device-routing.test.mjs` T11（同 session_id+同 workspace 两设备完全隔离、读 A 不改投 B）+ T05 的 Windows 路径透传 |
| T12 | `device-routing.test.mjs` T12（未认证 401；codex/phone/admin 三角色；if_revision 冲突 409 带当前值；未知设备 404；名称含 HTML 纯文本回读；非法输入 400）+ `bridge.test.mjs` 旧 hub 404→hub-upgrade-required（rename/select 在 NEW_TOOLS）+ CAPABILITY_MIN 0.9.0 能力门（deviceRename/deviceRoutingV2，deviceSelection 不算 V2） |
| T13 | `test/mcp-config.test.mjs`（四 harness；TOML env 子表合并保留用户键、JSON env、preview==apply、幂等、备份、注释保留）+ `test/cli.test.mjs`（真实子进程：--device 落 args、ZCODE_REMOTE_HOME 落 env、无 --device 时不写） |
| T14 | `test/mcp-e2e.test.mjs`（真实 stdio MCP 子进程 + 受控 hub：15 工具清单；select→list/read 往返到第二台设备；rename 设置→列表同源→冲突→清除回原名） |
| T15 | **PW-B09 PASS**（受控，run pwc-20261204T103；真实浏览器点击全流程，截图/aria 证据落 `.local/mobile-native/`）+ 回归 **PW-B01/B02/B03/B08 4/4 PASS** |
| T16 | R18/R19 既有套件全绿：wait-background 26、wait-background-stack、wait-slice、hub-wait-engine、execution-wait、controlled-send、upgrade 21、version-consistency——全部包含在最终全量 |

### 全量与后台运行

最终全量 `npm test` 以 ZCode 原生后台任务运行（任务 exec_542665f0，结束回合等通知后续接）：**tests 290 / pass 290 / fail 0，exit 0**。此前后台修复轨迹：hub 侧 liveSids 按账号+MID 取（跨账号同 MID 活连接不互相污染）；errorResult 透传 candidates/current；受影响旧测试按新回执形状更新（T05/T11 深比较、multi-target device 形状、OBS-03 关键键+device、F3/F9 版本桩解耦）。

### 受控与真实桌面的边界（如实声明）

- **全部验证在受控环境**（真实 hub/桥/direct 进程 + 夹具桌面边界）与**真实 stdio MCP 子进程**；真实桌面的跨设备发送、真机改名未执行（遵守规格：不部署、不改现网三台真机名字、不向其他真机会话发消息）。Codex 已在现网对三台在线设备完成只读 list/read（§1），本交付不重复。
- **未部署、未打 tag、未改现有 MCP 客户端配置**。部署时建议先 `zcode-bridge upgrade --check` / `--dry-run`（R19-D SSH preflight 将首次在真实服务器执行）。
- 手机页为受控 Playwright（真实浏览器点击 + 真实页面构建产物）；真实手机未测（未开维护窗口）。B01 的 live-desktop 分支本次未跑（只跑 controlled 集）。
- 能力拒绝路径（旧 hub 无 deviceRoutingV2/deviceRename）由单测覆盖，未连真实旧 hub。
- `device-metadata.json` 旧版（≤0.8.4）不识别该文件、忽略即可；0.8.4 回滚不影响旧配对数据（targets/operations 未改格式，仅新增字段）。

## 11. 部署与现网验收（Codex，2026-12-09）

随 0.9.1 部署（19:35:28，preflight / rsync / deploy.sh / healthz / release-cleanup 五步全过，三台设备在启动后 1.3 秒内全部重连）。现网只读验证：

- `zcode_list_devices`：4 条设备记录——Mac（默认，在线，名来自已保存链接）、两台 Windows（在线，自动名「设备 f792332f」「设备 4642f753」，alias 为空）、一条离线记录（设备 273c55d8）。`zcode_status` 的 capabilities 含 deviceSelection / deviceRoutingV2 / deviceRename。
- 显式 `device=f792332f…` 调 `zcode_list_sessions`：返回该 Windows 设备的 109 个会话（路径 `D:\…`），回执带 `device` 对象。
- 默认设备不受影响：默认会话上的 send→wait 链路在 0.9.2–0.9.4 上完成四次真实验收（见 `docs/WAIT-RETURN-R21-20261209.md`）。

未在现网执行：真机改名、跨设备发送、手机页真机点击（按规格保留给维护窗口）。两台 Windows 的显示名仍是自动名，可用 `zcode_rename_device` 或手机页「管理设备名」设置。回滚镜像：`rollback-20261209-v093`（0.9.3）；release-cleanup 每个仓库只保留最近两个 tag，更早的回滚镜像会被回收，回退到更早版本需从对应提交重新部署（`upgrade --allow-downgrade`）。

