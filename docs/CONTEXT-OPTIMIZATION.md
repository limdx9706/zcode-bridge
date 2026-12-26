# 输出精简与恢复

协作模式对等待和历史默认使用 compact。standard 保留业务回执。full 用于查原始历史。带 recall_ref 的输出可通过 zcode_task_inspect 的 recall 视图以 ref、offset、limit 分页恢复，按 next_offset 继续。缓存位于 MCP 主机数据目录的 recall 子目录，按 ZCODE_RECALL_DAYS 和 ZCODE_RECALL_BYTES 控制，默认 7 天与 64 MiB。敏感字段与常见凭据格式会被遮盖。metrics 统计当前缓存的字符、字节、恢复次数和截断量。

## 紧凑回执

- list 默认给最近五单。按 task_id 查询状态用 status，筛选进行中的任务用 open_only，翻页把 next_offset 传给 offset。查看完整任务书用 contract。
- models 的 q 对名称和 ID 做大小写、空格、下划线、点号和连字符归一化。session_id 指定要查询的会话。selection_source 标明当前选项来自桌面还是会话。
- 交付时保留证据缺口、变更路径、完整的小型差异、异常记录、最近三条命令或观察摘要以及最后一个动作。增量中需要补读的文件见 increment.review.files。用 execution 的 q 按字面搜索本次尝试的工具、命令、路径、状态和输出，再用 refs 取原文。history 支持 fields、cursor、message_id 和 tool_call_id，范围为会话最近 200 条。
- 终态回执将登记前已结束的后台工作计入 prior。登记后的失败、取消、仍在运行的工作和缺少结束时间的异常保留明细。

## 回放结果

2026-12-26 在本机离线比较已送达的紧凑 JSON 和同一份记录的新投影。按 Unicode 码点计数，复核异常事件、缺口和实际返回字段。整条回执仅统计仍有原始记录可核对的子集。

|样本|条数|原回执字符|当前字符|减少|
|---|---:|---:|---:|---:|
|交付证据部分|154|2,108,078|552,869|73.8%|
|整条交付回执|25|414,641|144,719|65.1%|

结果随工作内容和后台历史变化。字符数只描述工具输出体积。套餐消耗还受模型、上下文缓存和后续请求影响。

## 检查本机调用记录

在源码目录运行以下命令。最后一个参数可换成单个 Codex 会话 JSONL 文件。日期按 UTC 的调用开始时间筛选。

```bash
node tools/audit-bridge.mjs --since 2026-12-15 ~/.codex/sessions/2026/12
```

脚本逐行读取本机文件，按同一文件中的 call_id 配对请求和回执。输出工具及视图的次数、参数与回执正文字符数、错误码和结果分布。calls 与 replies 的差额表示样本内缺少回执。adjacentSame 记录相邻两次 Bridge 请求的工具名和原始参数完全相同的次数。

invalid_params 表示 MCP 拒绝了参数。user_cancelled、host_truncated 和 task.* 分别记录用户中止、宿主截断和任务状态。任务结果和测试结论仍以执行输出、代码和独立审查为准。
