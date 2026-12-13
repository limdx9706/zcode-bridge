# ZCode Bridge 研发协作

Bridge 提供独立的 [Bridge Spec](TASK-CONTRACT.md)、[交付审查](REVIEW-PROTOCOL.md)、[精简回执](CONTEXT-OPTIMIZATION.md)和[客户端接入](AGENT-COMPATIBILITY.md)。实现位于 lib/collaboration、lib/presentation、mcp/profiles.mjs 与 skills/zcode-bridge。

|阶段|交付与验证|
|---|---|
|P0 安装|npm 包包含 Skill 与引用文件，用临时 HOME 重复安装|
|P1 回执|历史定位、按需恢复、支付历史回放|
|P2 方法|任务独立可执行，主 Agent 独立调研与复核|
|P3 身份|任务与尝试分离，持久化、幂等投递和重启恢复|
|P4 验收|执行归属、版本检查、独立审查、返工和依赖放行|
|P5 适配|跨客户端安装与诊断，按真实版本核对配置|
|P6 行为验收|在无项目记忆的新客户端用一句退款需求验证调研、派单、等待、识别缺陷、返工、恢复与最终验收|

每个阶段按独立测试场景提交。通信回归覆盖长等待、订阅、后台中断、分片续等、Direct 断线和多设备路由。关键验证见 test/collaboration.test.mjs、test/mcp-e2e.test.mjs、test/presentation.test.mjs。
