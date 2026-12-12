# 客户端接入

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
