# 给 ZCode 的修复与接续 prompt

复制以下文本到本项目实施会话。此文件只交付指令，本轮未自动派单、未修改运行服务。

```text
继续原生手机远控任务。上一轮实际停在 fb21261 / DEV-03④，不是原生手机端完成；线上与全局 CLI 仍是旧版，web/src 尚未接官方页面。

项目：/Users/lidongxin/Desktop/杂事/zcode-remote-bridge
先完整读取：
1. docs/MOBILE-NATIVE-REVIEW-20261203.md
2. docs/MOBILE-NATIVE-NEXT-PLAN.md
3. docs/MOBILE-NATIVE-PLAN.md
4. docs/mobile-native-validation.md、mobile-native-defects.md、mobile-native-runbook.md
以及适用的 AGENTS.md。

本轮 Codex 仅做安装元数据核对、静态 Review 和环境盘点，没有跑测试、构建、浏览器、探针或模型消息；不要把这些静态结论写成动态复现或验收 PASS。你接下来的实施轮要按计划修复并进行必要验证，恢复原任务的 Playwright 逐项验收要求。

先完成 NEXT-PLAN 的环境准备，再按 R0→R1→R2→R3→R4 推进。不要立即安装当前候选到全局或生产，也不要一上来就开第二个上游测试。

必须处理的发现：
- REV-01：Upstream 没有 connected 属性，新设备/ws2 入口一直看到未连接。
- REV-02：实际 ChannelClient 也没有 connected 属性，网关会拒绝所有真实调用。
- REV-03：ChannelServer 在 bridge-ready 前发 Initialize，官方页面此时尚未创建 adapter；目前测试提前建 pageClient 掩盖了问题。
- REV-04：上游已绑定 hub clientId，透传浏览器 initialize 会触发 clientChanged；RPC 两侧终结还不等于 V4 客户端身份和 topic 订阅已隔离。
- REV-05：手机网关直接 channel.call，绕开 Codex 优先调度；长回复等待仍需拆分。
- REV-06：native-probe 从错误模块导入 nativeRequest；snapshot/resolve 未正确 attach；snooze 应为原生命令；direct 探针会踢候选 hub，不能拿它观察正在运行的候选。
- REV-07：自写 WebSocket 分片累计/发送背压无严格内存边界，帧大小计量漏了 server_ts。
- REV-08：白名单漏掉官方按方法补发的 GenUi.listState/适用 Highspeed 能力；按方法和 scope 修，不整通道开放。

不要只修属性名然后继续透明转发。先明确上游连接快照/lease 的真实接口，再实现下游 V4 会话代理、订阅 broker、引用计数、命令对账和统一调度。握手、订阅和 flowState 的消费者归属必须具体设计；不允许用第二座桌面连接或统一 clientId 字符串冒充隔离。

测试替身必须遵守真实类形状，不得再次通过手加 connected 让局部测试绿。下一轮新增 NEXT-PLAN 的 RVT-01～09 行为覆盖，并继续原 85 项 PW 和官方功能盘点增补项。不得用仅匹配源码字符串的测试代替行为。

环境方面：
- 已有 Node 22/26、Chrome、Playwright 缓存和 QA 配置；当前候选端口 18791 空闲、无 PID 遗留。这只是上轮盘点，启动前重新确认。
- 使用 Bash+独立 Playwright 完成手机触控仿真、多 context、离线和 trace；MCP 扩展模式的 context 限制不能成为停工理由。
- 将正式测试依赖项目化锁定；官方 UI 来源和构建 overlay/锁文件可重建，不能只校验 HEAD 就接受未知脏源码。
- 修好同连接探针与维护控制器，先停旧上游再启候选，结束先停候选再恢复旧状态。加维护锁、PID/目标核验、异常清理和独立恢复兜底；所有真实请求端指向候选，不改用户全局配对。
- 现有 OCR 只能辅助文字/坐标/像素，不得单独冒充实际看图。保留 ENV-01，准备能执行的图像证据与官方截图差异/几何检查；做不到的视觉项不能静默改 PASS。不要求额外硬件。
- 服务器约 95% 磁盘占用且 swap 满，本机构建，不全局 Docker prune。生产 Nginx 尚无 WebSocket Upgrade，发布时按 NEXT-PLAN 的本站点片段准备、验证和回滚；不是现在就改线上。
- 安装/升级工具链或实质修改项目运行环境时，同任务更新 /Users/lidongxin/Desktop/软件安装与环境管理.md。

每个阶段都按：必要验证范围→实现→相关检查→Playwright/真实链路观察→缺陷记录→修复→从初态重测→证据归档→小提交。正式 UI 测试中不修改页面 store、注入 handler/fetch、force 点击或修改基线掩盖问题。真实模型回合只用精确 ake，其他状态优先受控服务，避免昂贵重复测试。

R0～R3 的兼容切片通过，只能把 DEV-03 标 PASS；随后继续 DEV-04～19。阶段汇报写入台账，不是结束整个任务的理由。若有原生持续目标能力，保持总目标和门禁直到真正完成。

只在总计划 DONE 门禁、完整 PW 和实际安装/发布范围都达到时宣布完成。已有授权范围内可逆修复继续自主做；确实需要用户登录、超出授权的维护或外部持续阻塞时给证据和断点，明确未完成，不编造通过，也不无限重试花费模型额度。

现在先固定实际 HEAD/工作区状态，读取 Review，开始环境准备及 R0 修复。
```
