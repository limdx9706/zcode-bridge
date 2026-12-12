# 输出精简与恢复

协作模式对等待和历史默认使用 compact。standard 保留业务回执。full 用于查原始历史。带 recall_ref 的输出可通过 zcode_task_inspect 的 recall 视图以 ref、offset、limit 分页恢复，按 next_offset 继续。缓存位于 MCP 主机数据目录的 recall 子目录，按 ZCODE_RECALL_DAYS 和 ZCODE_RECALL_BYTES 控制，默认 7 天与 64 MiB。敏感字段与常见凭据格式会被遮盖。metrics 统计当前缓存的字符、字节、恢复次数和截断量。

2026-12-12 对本机历史等待回执进行离线回放。比较紧凑 JSON 数组的 JS 字符串长度，逐条检查状态、错误、结果、交互、部分结果标志和断线信息。

|样本|条数|原始|投影|减少|
|---|---:|---:|---:|---:|
|支付|102|861083|312007|63.77%|
|Bridge|64|165451|94373|42.96%|

压缩率随后台工作分布变化。上述数字仅衡量回执长度。计费取决于客户端与模型。history 视图支持 fields、cursor、message_id 和 tool_call_id，范围为桌面最近 200 条。窗口缺失时补充证据。
