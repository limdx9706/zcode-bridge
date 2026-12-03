# 原生手机远控：静态 Review 后的修复与接续计划

日期：2026-12-03。起点：`fb21261`。

关联：[本轮 Review](MOBILE-NATIVE-REVIEW-20261203.md)、[接续 prompt](MOBILE-NATIVE-NEXT-PROMPT.md)、[总计划](MOBILE-NATIVE-PLAN.md)。

## 0. 本轮范围与下一轮目标

本轮用户要求安装核对、代码 Review 和环境准备，不做实际测试。因此本文件列出的行为验证均是**下一实施轮**的要求，不是本轮通过记录。

下一轮先修已确认的网关/探针问题，证明真实类、官方页面时序和 V4 业务身份可以共用；再接官方候选页，继续原计划 S1～S4 和完整 PW 台账。不得以“网关几个模拟测试过了”代替原生手机端完成。

保留已提交的 ws2 双端终结、官方源码盘点、基线图片和台账成果；修复不要求另造整套底层 relay，也不能通过再开一条桌面连接逃避共享。

## 1. 安装决策

- 当前全局 CLI 0.3.0 和生产旧 hub 继续保留。它们不是已安装的新原生手机端。
- 不把当前候选代码直接升级到全局或生产：REV-01～07 尚未关闭，页面也未接线。
- 候选可验证后再统一版本、构建 ID、全局包和服务器镜像；是否需要更新全局 CLI 取决于公共入口变化，不因“有新 hub 文件”就盲目安装 npm 包。
- 真实验证阶段，Codex 测试进程显式使用候选 URL/角色，不能改用户全局配对，不能让旧 hub 和候选同时连接同一窗口。

## 2. 环境准备清单

状态含义：`READY` 是本轮已从文件/元数据确认；`PREPARE` 是下一轮要完成的准备；不将 READY 写成行为测试 PASS。

| 项目 | 状态 | 现有事实及下一动作 |
| --- | --- | --- |
| 源码与回退基线 | READY | review 固定 fb21261；新修复另做小提交，不覆盖实施者原提交 |
| 运行时 | READY | Node 22/26 路径存在；bridge 使用既有 Node 22，UI 构建使用已验证的 Node 26 工作区路径 |
| Chrome/Playwright | READY | 系统 Chrome 与既有 Playwright 缓存路径存在；本轮未 launch。下一轮重新确认工具可调用后再记动态结果 |
| 项目化测试依赖 | PREPARE | 将所需 Playwright/测试 runner 版本写入项目清单和锁文件，不能长期只靠 npx 缓存 |
| 候选配置 | READY | `.local/mobile-native/20261203-2104-4a4171a/candidate-hub/` 的 env/data 凭据存在且 0600；没有读取输出令牌 |
| 候选端口/PID | READY | 本轮 18791 无监听，候选 PID 文件不存在；下一轮启动前再确认，不用历史 PID 杀进程 |
| 候选启动和回滚 | PREPARE | 将手工 stop/start 步骤做成可重复的维护控制器，见第 3 节；当前 runbook 不是自动回滚保证 |
| QA 探针 | PREPARE | 先修 REV-06，再验证 import、attach、命令封装；必须经同一候选连接，不能 direct 抢槽 |
| 官方源码/锁文件 | PREPARE | 固定完整 UI commit、协议 revision、构建 overlay、依赖锁和文件 hash；拒绝未声明源码改动 |
| 图像证据 | PREPARE | 保留 OCR 辅助，单列图像输入能力限制；按第 4 节确定可执行的视觉证据路径 |
| 生产代理 | PREPARE | 当前无 Upgrade 转发；先准备本站点专用 ws2 配置与回滚，不在修复阶段改线上 |
| 服务器资源 | PREPARE | 系统盘约 2.2GiB 可用、95%，swap 满；本机构建，发布前只核算本项目资源，不全局清缓存 |

本轮 inventory：`.local/mobile-native/review-20261203-fb21261/inventory.json`。旧环境证据和截图仍可作为准备线索，不复用成新代码的行为通过结果。

## 3. 独占真实目标的维护控制器

桌面 QA 第二窗口目前不可用，沿用总计划 2.2.3 的独占切换。控制器的实施和验证属于下一轮，禁止把下面的要求写成“当前已经有脚本”。

1. 取得本项目维护锁，写入 run-id、操作者、目标、原容器状态、候选进程信息及恢复命令。
2. 检查当前任务授权已包含该项目必要可逆维护；已有授权直接执行，不重复申请。确实超出范围时，先交付具体维护方案。
3. 先停止该目标的旧上游，再启动候选。确认角色和目标均指向候选，之后才允许真实桌面请求。健康接口不能替代目标身份确认。
4. 候选启动脚本固定 cwd，正确引用 ROOT/RUN_ID，保存真实 PID、命令路径和运行标记。stop 前核验 PID 仍是该 run 的进程，不只凭一个 PID 文件 kill。
5. EXIT/INT/TERM 使用统一 cleanup：先停自己的候选，再恢复旧容器原有状态。恢复不应把原本已停的服务误启动；失败要保留恢复错误与最小人工命令。
6. 防止断网、进程被强杀导致本机 trap 不执行：在维护前安排独立于执行进程的恢复兜底或明确超时恢复机制，并保证候选持有有效维护 lease 才连接上游。恢复旧 hub 前先使候选失去连接资格，避免兜底恢复制造双 owner。
7. 在隔离夹具中验证中途异常与重复 cleanup，再做最小真实切换。退出后留下恢复证据，不能仅写“已执行 docker start”。
8. 原生 snapshot/snooze/resolve 只通过候选 hub；本轮发现的 native-probe direct 路径不可在候选在线时使用。保留 direct 救援时须同时停掉所有受管 hub，并单独标记非正式验收窗口。

## 4. 视觉证据准备

- ZCode 上轮报告的 `Media omitted ... model does not support image input` 是当前执行通道限制，不能归因于 Playwright 无法截图。
- 下一轮先在准备阶段确认当前 Read/图像工具是否真的把截图交给支持图像的通道；只改模型名称或打印“已读图”不算证据。没有这种能力就如实保留 ENV-01。
- Playwright 仍应保存截图，采集元素边界、遮挡/命中区域、computed style、滚动可达性、a11y，并对同数据官方基线做可解释像素差异。OCR 是文字/坐标辅助，不是全部视觉检查。
- 不将 OCR 单独结果记成原计划要求的“实际看图已通过”。无法完成的视觉判断项保持明确状态，或由具备图像输入的审阅通道复核；不能擅自降低用户的验收门槛。
- 这不需要额外硬件。当前用户规定的测试上限仍是 ZCode/Bash/Playwright 浏览器手机仿真。

## 5. 下一轮开发分阶段清单

### R0：修接口形状与工具准备

- [ ] FIX-01 关闭 REV-01：统一 Upstream 连接快照，设备列表、ticket 和 ws2 共用真实连接事实，明确未连接/连接中/已连接/换代。
- [ ] FIX-02 关闭 REV-02：网关不再读取 ChannelClient.connected；上游 lease 含 client、generation、target、有效性检查和 release（接口示意，非现成 API）。
- [ ] FIX-03 修探针模块链接、detail 的 attach/detach、snooze 原生命令、resolve 生命周期及 QA 目标限制；去掉候选运行时 direct 观察。
- [ ] FIX-04 修 runbook 与台账：PRE-08 分开“独占接入可用”和“真实交互触发未过”；PRE-11 回填已有构建日志；OCR 不冒充视觉通过。
- [ ] FIX-05 准备项目化依赖、可再生官方源码与构建 overlay，避免隐式脏锁文件；记录本次工具链实质变化到桌面维护文档。

下一轮必要验证：真实 Upstream/ChannelClient 的对象形状、无连接与已连接状态、探针入口能加载且走候选；拒绝只给替身增加 connected 过关。本阶段完成后提交一次。

### R1：业务身份和订阅 broker

- [ ] FIX-06 关闭 REV-04：hub 独自完成上游 V4 handshake；浏览器自己的 hello/initialize 在下游终结。保留每个下游 clientId 和能力，不将其覆盖到唯一上游绑定。
- [ ] FIX-07 对话/topic 订阅按目标、下游、subscriptionId、代际管理；上游合并/引用计数，事件路由给正确消费者。一个页面 unsubscribe/close 不释放 Codex 需要的订阅。
- [ ] FIX-08 明确 snapshot、resync、command query、flowState、cancel、dispose 的归属与转换。不能只把 clientId 替换为 hub 字符串后继续任意透传。
- [ ] FIX-09 接入统一调度，关闭 REV-05：手机 RPC 和 Codex 都经过相同的调度/临界区；命令提交与回复等待分离；问题回答按依赖继承优先级。

下一轮必要验证：两个不同下游 clientId、同/不同 topic、Codex 与手机交错、关闭一个下游、重建代际；确认没有 clientChanged、订阅替换和跨目标事件。不能用第二座上游桥解决。

### R2：握手时序与传输容量

- [ ] FIX-10 关闭 REV-03：延迟 ChannelServer 初始化；先发 bridge-ready 并建立官方页面接收路径，再激活 Initialize。新连接和恢复沿同一状态流程。
- [ ] FIX-11 关闭 REV-07：分片总字节在收包过程中受限，发送队列有预算/writableLength/drain 与超限反馈，ACK 不被饿死；最终帧计量包含 server_ts。
- [ ] FIX-12 优先使用锁定的成熟 WebSocket 库，或者列全自写实现的协议门禁；不要继续只用小帧测试证明 RFC 和内存边界。
- [ ] FIX-13 对 bridge-ready/error/degraded、ticket/device/心跳等使用真实官方 schema；内部原因映射到官方枚举，不把 arbitrary reason 原样发给页面。

下一轮必要验证：浏览器按“等 ready→建 adapter/ChannelClient”的真实顺序接入，而不是先建测试客户端等 gateway。补断 ACK/初始帧、慢读、连续分片和近上限帧的行为覆盖。本阶段完成后提交。

### R3：最小官方候选页与服务完整性

- [ ] FIX-14 接上官方设备入口、Root/手机壳和 services，不再使用当前简化页面作为候选。
- [ ] FIX-15 关闭 REV-08：按完整官方暴露策略补 GenUi.listState 和适用的 Highspeed 方法；按方法/scope 收窄，不整通道开放。
- [ ] FIX-16 先固定一个 QA 目标，实现登录→设备→项目→任务→读取→发送→实时回复→原生问题回答的纵向切片。
- [ ] FIX-17 使用最终生产构建的候选资源，buildId 与代码/协议/源码 overlay 匹配；不能只在 Vite dev 上通过。
- [ ] FIX-18 从 UI 与真实桌面链路证明 FIX-01～17 共同生效，再将 DEV-03 标 PASS。当前单元测试历史记录只保留为局部证据。

阶段门禁：任何 P1 未关闭，不铺开更多页面功能、不安装到生产。通过后再继续总计划，而不是把这个最小切片当最终完成。

### R4：恢复总计划 S1～S4

- [ ] 对照实际 FIX 成果更新 DEV-04～19；已有修复可复用，但不能遗漏设备/窗口/远程 scope、导航、草稿、审批、队列、停止、附件和能力开放入口。
- [ ] 运行原 85 项固定 PW 及功能盘点增补项；两者用例按总计划 6.2 的真实子场景要求记录。
- [ ] Playwright 使用真实用户操作、手机触控仿真、独立 context、逐项证据。FAIL→根因→修复→初态重测，关键 suite 最终 retries=0。
- [ ] 模型读写只用精确 ake；状态/故障/并发优先受控服务，避免重复高峰付费。
- [ ] 完成所有门禁后准备本项目部署与回滚；生产镜像/静态资源/全局入口分别核对内容，不能只比较 0.3.0 字符串。

## 6. 下一轮必须增加的针对性检查

以下是对原 PW 的补充，不替代其余 85 项：

| ID | 针对发现 | 必须覆盖的行为 |
| --- | --- | --- |
| RVT-01 | REV-01/02 | 实际 Upstream 返回实际 ChannelClient；设备、pairing、一次方法和事件能进入真实代码路径 |
| RVT-02 | REV-03 | 先 workspace-bridge-open，收到 ready 后才创建页面 adapter；Initialize 可达且不等待固定 sleep |
| RVT-03 | REV-04 | 两个下游 clientId 不改上游绑定；同 topic 正确多播，各自取消和重连互不破坏 |
| RVT-04 | REV-05 | 手机请求与 Codex 都走同一调度；长等待不占位，持续 Codex 排队下问题回答能解锁 |
| RVT-05 | REV-06 | snapshot 真能读 pending；snooze/resolve 用原生命令；探针不创建另一个桌面 owner |
| RVT-06 | REV-07 | 分片总量、近上限 server_ts、慢手机/背压均有界，Codex 通道不被共享进程内存积压拖垮 |
| RVT-07 | REV-08 | 官方发送前 listState 及其他受限方法可用；不允许的方法仍明确拒绝 |
| RVT-08 | 维护控制器 | 启动失败、执行中异常、重复 cleanup、维护 lease 失效都能安全恢复且无双 owner |
| RVT-09 | 可重现构建 | 干净来源＋固定 overlay/锁文件可重建同候选；未声明源码修改会被拒绝或明确标识 |

下一轮按需新增必要行为测试；不增加纯源码字符串断言来“证明没有 connected 字样”，而是跨真实接口验证行为。

## 7. 生产 ws2 代理配置准备

以下为**待部署的本站点配置片段**，本轮没有写入 Nginx。应用修复、候选验收和发布授权齐备后，合入该站点的 HTTPS server，保留原有其他 location 与证书配置。

```nginx
location = /ws2/terminal {
    proxy_pass http://127.0.0.1:18790;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 420s;
}
```

路径如在实施中改变，必须同步候选页面、服务端、配置与测试。真正部署时备份原文件、验证配置、仅 reload 本项目所需站点，再经正式 URL 验证实际 Upgrade 与手机闭环；本轮没有进行这些动态操作。

## 8. 防止再次阶段性提前结束

阶段成果以提交和台账记录；它们不是最终完成。任务遇到可自主修复的问题继续推进，不能在“DEV-03④进行中”发最终交付并停止。

下一执行轮若具备原生持续目标能力，应以总目标及完成门禁持续持有任务；无该能力时仍保存持久断点并如实报告剩余项，不编造已完成。真实外部阻塞、用户暂停/取消按原计划处理，不无限花模型费用。

最终报告必须同时说清：代码完成情况、实际安装的内容版本、生产运行的镜像/资源版本、逐项动态证据，以及未完成/未上线事项。阶段测试绿不能替代上述任何一项。
