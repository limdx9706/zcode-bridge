# 独立审查

质量由我们一起把关。把执行者的总结视为待核实的声明。

1. 对照任务书和 acceptance 阅读实际修改。检查需求遗漏、范围、异常、并发、数据一致性及兼容性。逐个读取 increment.review.files 中的完整差异和新文件。overlaps 表示原先已有修改、需要单独核对的文件。核实哪些变化属于本轮。
2. 按时间顺序看执行历史、失败与重试、测试代码和真实输出。工具调用完成只说明调用结束。核对实际执行范围、退出码、日志和测试后发生的改动。对照最终代码判断覆盖情况，按需补查或复测受影响的部分。
3. 用 zcode_task_review 的 review 写一段独立判断，说明核对了什么、实际行为、测试依据、缺口和影响。通过选 accepted。发现明确缺陷时选 changes_requested，带 rework=true 和 fix，写明文件、触发条件、实际与预期行为、修复要求和复测方法。Bridge 发送原任务和修复要求并等待。需要先和用户商定业务决定时可仅记录 changes_requested。终止任务选 abandoned 并写 reason。

回执中的 evidence.history 是最近的执行摘要。使用 zcode_task_inspect(view=execution, task_id) 分页或搜索完整事件，q 搜命令、路径、工具或状态，refs 批量展开最多 20 条，ref 和 offset 续读单条。重启或审查版本变化后先读取 view=evidence。用 view=contract 恢复任务书。远程仓库或本地起点不可用时按实际可访问的仓库和执行记录补查，明确标出待验证事项。
