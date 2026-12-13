# 执行

ZCode 按任务书完成开发、自测和总结。Bridge 采集代码变化、执行记录和测试结果。派发的这一次调用挂到任务结束，timeout_ms 留空，调用挂起期间就是等待。后台执行用 wait=false。中断后用 zcode_task_inspect(view=wait, task_id) 一次调用续等。保存本轮记录后自动压缩。

