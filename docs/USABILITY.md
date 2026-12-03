# 插件实际使用与修复

## 2026-12-03

| 实际问题 | 修改 | 验证 |
| --- | --- | --- |
| MCP 只能连单一用户 hub，新用户必须自建服务器 | 同一 CLI/MCP 入口支持 direct/hub/auto；新用户 direct，旧配对沿用 hub | 模拟连接、真实 HTTP 与 ake 对话交叉验证 |
| 按 sess_ 读取时 CLI 依赖本机 SQLite 路径 | 从桌面原生项目服务解析会话工作区 | 未传 workspace 直接读取新测试会话成功 |
| 工具未提供创建会话和模型目录，测试必须写底层脚本 | 增加 models/create 命令与 zcode_list_models/zcode_create_session | 目录和创建参数行为检查，原生 ake 创建实测 |
| guide 参数与 vendor 原生接口的 steer 不一致 | 公共 guide 在原生边界映射为 steer | 协议行为检查；保留 send/queue 名称 |
| 等待回复可能把发送前的旧助手消息算作新结果 | 投递前记录消息边界，仅接受后续稳定回复 | 旧回复超时、新回复成功检查 |
| 被拒绝的发送回执仍被包装为成功 | 检查原生 accepted；拒绝保留 ack 并返回业务失败 | 成功/拒绝/异常的附着释放检查 |
| 未知 MCP 方法、坏 JSON 缺乏规范响应 | -32601/-32700/-32602；保留 Codex 辅助方法合法空响应 | stdio 分片、CRLF、超长行恢复与 EOF 检查 |
| 子命令用法难发现，发送失败可能误切换/重试 | help/--help、参数校验、明确错误；无自动传输回退或业务重发 | 离线帮助、错误与仅一次投递检查 |

独立执行器 `zcode-executor` 的帮助与 x_/sess_ 指引修复见其项目 `docs/USABILITY.md`，已安装 0.6.0-local.2。
