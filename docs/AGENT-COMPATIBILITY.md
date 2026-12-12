# 客户端接入

Node.js 22+。客户端启动 zcode-bridge mcp，使用 stdio JSON-RPC。mcp-config --client CLIENT 预览，追加 --apply 写入。默认工作流来自 initialize.instructions、工具说明和 next_action。支持扩展的调用方可在握手和单次调用中协商 Tasks。

|客户端|配置|验证范围|
|---|---|---|
|Codex|~/.codex/config.toml，tool_timeout_sec=10800，安装 Skill|隔离目录打包安装与重复安装|
|Claude Code|~/.claude.json，安装 Skill|隔离目录打包安装与重复安装|
|Cursor|~/.cursor/mcp.json|配置测试|
|Gemini CLI|~/.gemini/settings.json|配置测试|
|通用客户端|手动注册 stdio|按客户端实际超时调整等待预算|

客户端重启后用 status 视图核对配置。配置测试、stdio 握手和真人使用分别记录。
