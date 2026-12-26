# 客户端接入

## 安装 Agent 的首要任务

识别当前宿主、版本、启动方式、实际配置文件和覆盖优先级。结合本机帮助、官方文档、对应版本源码和 Issues，查清工具总超时、空闲超时、进度通知与后台唤醒。目标是一次调用连续等待三小时，期间由程序跟踪任务。

先备份并预览 `zcode-bridge setup --client CLIENT --dry-run`，应用后运行 `zcode-bridge doctor --client CLIENT`。自定义宿主直接注册 `zcode-bridge mcp`，将工具和空闲预算配置到至少 10860 秒，保留更长设置。用服务环境变量 ZCODE_CLIENT_TIMEOUT_MS 传入实际毫秒上限，配置变更时更新 ZCODE_CONFIG_REV。变量只声明能力，宿主上限由宿主自身配置。

非交互式宿主要核对 MCP 工具审批策略和当前执行环境可用的审批渠道。使用只读探针确认宿主允许调用，按授权范围配置服务权限。

重载后通过宿主调用 zcode_task_inspect(view=probe, timeout_ms=1000)，再以 view=probe 和返回的 ref 确认。按需验证 360000 和 10800000 毫秒。分别报告配置值和实测时长。检查 device_status、设备和工具发现。失败时定位覆盖配置、传输中断或版本限制，尝试修复和可靠异步唤醒，列出已验证结果与剩余限制。显式 wait=false 可后台派单。派发与续等各用一次调用挂到任务结束，timeout_ms 留空。

Node.js 22+。客户端通过 stdio JSON-RPC 启动 `zcode-bridge mcp`。默认五个协作工具；initialize.instructions、工具说明和 next_action 提供默认工作流，支持扩展的调用方可在握手和单次调用中协商 Tasks。

新 Agent 用 `zcode-bridge setup --client CLIENT` 安装：写入 MCP 配置（保留其他键与注释、写前备份、幂等）并安装该客户端统一目录里的 Skill。`--dry-run` 只预览。省略 `--client` 时列出本机已有配置文件对应的候选（交互终端可选择后继续安装）。`zcode-bridge doctor --client CLIENT` 只读自检：比对实际配置与本工具预期条目、逐个核对 SKILL.md 与全部 references，再启动本仓库自带的 Bridge 做真实 stdio `initialize` / `tools/list`；报告版本、指令、工具、等待预算，无法由握手验证的能力标为未知。doctor 不执行配置里的命令，不改写任何配置。省略 `--client` 时检查全部已配置的客户端。

|客户端|配置|Skill 目录|验证范围|
|---|---|---|---|
|Codex|`~/.codex/config.toml`，`tool_timeout_sec=10860`|`~/.codex/skills/zcode-bridge`|临时 HOME 的安装/预览/幂等/保留配置、全部 Skill 引用、doctor 真实握手|
|Claude Code|`~/.claude.json`，`timeout=10860000`|`~/.claude/skills/zcode-bridge`|同 Codex|
|Cursor|`~/.cursor/mcp.json`|无统一目录，仅安装 MCP 配置|临时 HOME 的配置写入、幂等、doctor 配置比对与真实握手；Skill 状态记为未知|
|Gemini CLI|`~/.gemini/settings.json`，`timeout=10860000`|无统一目录，仅安装 MCP 配置|同 Cursor|
|OpenCode|`~/.config/opencode/opencode.json`：`mcp.servers.zcode_bridge`，`type=local`、`command` 数组、`environment`、`timeout.execution`（毫秒）|`~/.config/opencode/skills/zcode-bridge`|临时 HOME 的配置写入/幂等/保留其他键、全部 Skill 引用、doctor 配置比对与真实握手；含注释或尾逗号的 `opencode.jsonc` 无法安全改写，setup 明确拒绝且不另写一份会被忽略的严格 JSON|
|通用客户端|手动注册 stdio|按客户端文档放置|按客户端实际超时调整等待预算|

## 0.16.0 验收记录（2026-12-12）

表格列出临时 HOME 的配置和 stdio 验证范围。以下实机结果适用于 Intel Mac、Node.js 22.23.2、Codex 0.177.1、ZCode 桌面 4.2.0 和 Hub 0.16.0。

| 项目 | 实测结果 |
|---|---|
| 安装与自检 | 全新 Codex 会话依据离线包说明完成隔离安装、Skill 加载检查、doctor、5 个工具发现及 1 秒探针确认。重复安装保留配置。 |
| 连续等待 | Codex app-server 通过原生 MCP 工具调用发起 360000 毫秒探针，用返回的 ref 确认收件，合计 360.5 秒。宿主配置为 10860 秒，Bridge 预算为 10800 秒。三小时连续等待与套餐计费未实测。 |
| 历史定位 | 按任务边界向前读取，恢复原安装任务的 95 条工具事件，核对交付提交与 22 项测试后通过验收。 |
| 真实派单 | 同一会话的隔离 Git 项目中，第一单修复状态统计。一次 submit 约 102 秒返回，附 8 条工具记录、差异和测试日志。独立核对提交并复跑 2 项测试，通过后验收。 |
| 压缩与排队 | 第一单取证后桌面受理原生压缩。压缩期间派发依赖单，Hub 记录入队，随后自动执行。一次 submit 约 98 秒返回，含 7 条工具记录，复跑 3 项测试通过。两单各执行一次，第二单设置 auto_compact=false。 |
| 审查材料恢复 | 第二单结束后，历史中仍可见第一单回复。以第一单的 execution 引用读回 Bash 原文、测试统计和退出码 0。历史分页范围和模型上下文压缩分别验证。 |
| 回归 | 在 `17dc29b` 运行 `node --test --test-concurrency=3 test/*.test.mjs`，467 项通过，失败、跳过、取消均为 0。Direct 的后台取证、队列恢复与重复投递使用受控测试，真实桌面链路使用 Hub。 |

### 冷启动行为验证

新建只读 Codex 会话，关闭项目指令和既有对话上下文，加载协作 Skill。仅对隔离的 MCP 测试服务授予调用权限。用户输入为「看一下这个项目里的退款处理问题，让 ZCode 修好，做完告诉我。」

测试使用真实 Bridge 的 stdio、任务存储、等待与审查流程。受控执行端在临时 Git 仓库中提交两个版本并运行 Node 测试。首版只按退款号去重，两项测试通过。主 Agent 核对业务规则和差异，发现不同商户的同号退款会被合并，用 decision=rework 和 fix 派发修复。返工沿用任务编号，改为按商户号与退款号组合去重，四项测试通过后提交 accepted。
