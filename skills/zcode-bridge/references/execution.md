# 执行

ZCode 按任务书完成开发、自测和总结。Bridge 采集代码变化、执行记录和测试结果。派发默认等待，后台执行用 wait=false。中断后用 zcode_task_inspect(view=wait, task_id) 续等。保存本轮记录后自动压缩。

