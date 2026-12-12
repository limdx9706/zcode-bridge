# 客户端接入

## 安装 Agent 的首要任务

识别当前宿主、版本、启动方式、实际配置文件和覆盖优先级。结合本机帮助、官方文档、对应版本源码和 Issues，查清工具总超时、空闲超时、进度通知与后台唤醒。目标是一次调用连续等待三小时，期间由程序跟踪任务。

先备份并预览 `zcode-bridge setup --client CLIENT --dry-run`，应用后运行 `zcode-bridge doctor --client CLIENT`。自定义宿主直接注册 `zcode-bridge mcp`，将工具和空闲预算配置到至少 10860 秒，保留更长设置。用服务环境变量 ZCODE_CLIENT_TIMEOUT_MS 传入实际毫秒上限，配置变更时更新 ZCODE_CONFIG_REV。变量只声明能力，宿主上限由宿主自身配置。

重载后通过宿主调用 zcode_task_inspect(view=probe, timeout_ms=1000)，再以 view=probe 和返回的 ref 确认。按需验证 360000 和 10800000 毫秒。分别报告配置值和实测时长。检查 status、设备和工具发现。失败时定位覆盖配置、传输中断或版本限制，尝试修复和可靠异步唤醒，列出已验证结果与剩余限制。显式 wait=false 可后台派单。


Node.js 22+。客户端通过 stdio JSON-RPC 启动 `zcode-bridge mcp`。默认六工具（协作入口）与协议不变；initialize.instructions、工具说明和 next_action 提供默认工作流，支持扩展的调用方可在握手和单次调用中协商 Tasks。

新 Agent 用 `zcode-bridge setup --client CLIENT` 安装：写入 MCP 配置（保留其他键与注释、写前备份、幂等）并安装该客户端统一目录里的 Skill。`--dry-run` 只预览。省略 `--client` 时列出本机已有配置文件对应的候选（交互终端可选择后继续安装）。`zcode-bridge doctor --client CLIENT` 只读自检：比对实际配置与本工具预期条目、逐个核对 SKILL.md 与全部 references，再启动本仓库自带的 Bridge 做真实 stdio `initialize` / `tools/list`；报告版本、指令、工具、等待预算，无法由握手验证的能力标为未知。doctor 不执行配置里的命令，不改写任何配置。省略 `--client` 时检查全部已配置的客户端。

|客户端|配置|Skill 目录|验证范围|
|---|---|---|---|
|Codex|`~/.codex/config.toml`，`tool_timeout_sec=10800`|`~/.codex/skills/zcode-bridge`|临时 HOME 的安装/预览/幂等/保留配置、全部 Skill 引用、doctor 真实握手|
|Claude Code|`~/.claude.json`，`timeout=10800000`|`~/.claude/skills/zcode-bridge`|同 Codex|
|Cursor|`~/.cursor/mcp.json`|无统一目录，仅安装 MCP 配置|临时 HOME 的配置写入、幂等、doctor 配置比对与真实握手；Skill 状态记为未知|
|Gemini CLI|`~/.gemini/settings.json`，`timeout=10800000`|无统一目录，仅安装 MCP 配置|同 Cursor|
|OpenCode|`~/.config/opencode/opencode.json`：`mcp.servers.zcode_bridge`，`type=local`、`command` 数组、`environment`、`timeout.execution`（毫秒）|`~/.config/opencode/skills/zcode-bridge`|临时 HOME 的配置写入/幂等/保留其他键、全部 Skill 引用、doctor 配置比对与真实握手；含注释或尾逗号的 `opencode.jsonc` 无法安全改写，setup 明确拒绝且不另写一份会被忽略的严格 JSON|
|通用客户端|手动注册 stdio|按客户端文档放置|按客户端实际超时调整等待预算|

验证边界：以上结论来自临时 HOME 中的受控文件与真实 stdio 握手；未在各客户端图形界面内执行模型回合，也未改动本机已安装客户端的配置。客户端重启后用 `status` 视图与 `doctor` 回执核对；配置测试、stdio 握手与真人使用分别记录。
