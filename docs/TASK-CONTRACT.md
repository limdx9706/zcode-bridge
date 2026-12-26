# 任务书

主 Agent 先核实需求、现状、相关历史和可选方案。为只拿到仓库与本单正文的实现者写清足以独立工作的事实和决策。一单交付一个可验证结果，内部步骤写细，值得分别验收时再拆单。延期项在现有计划或交接摘要中写明出处、剩余行为和接回时机。新增保护前，说明已有保证下仍可触发的失败。

在 zcode_task_submit 顶层填写 task_id、session_id、workspace、task、self_test 和 acceptance。

- workspace 取自 sessions 返回的会话工作目录。仓库位于子目录时加 repository。需要核对起点时加 head。
- task 以用户的口吻写，用“我”陈述需求和原因，例如“我需要离线安装包在断网环境下能装能跑”。用 Markdown 写目标、事实、路径、范围、实现顺序和行为边界。给出具体输入与预期结果。涉及资金、权限、并发或数据变更时，提前解决业务歧义，写明反例、失败恢复和必须保持的行为。明确哪些冲突要停下反馈。
- self_test 描述应验证的行为、场景和预期结果，写清验证充分的条件，涉及共享风险、额外失败或项目要求时扩大范围。返工以最新 fix 中的复测范围为准。ZCode 根据项目选择执行方式。
- acceptance 记录主 Agent 准备独立核对的要点，随结果交给主审。

ZCode 收到工作目录、任务正文、累计修复要求和自测目标，负责实现、自测、修复、提交和简述结果。

## 派发示例

~~~json
{
  "task_id": "pagination",
  "session_id": "sess_example01",
  "workspace": "/work/app",
  "task": "我需要订单列表始终显示当前页。修改 src/orders.js 的请求处理，沿用本页加载状态。仅最新请求可更新表格、错误提示和加载状态。",
  "self_test": "让第二页先返回，再分别让第一页成功和失败，确认仍显示第二页且加载状态正确。",
  "acceptance": "核对乱序响应、异常分支和正常翻页，检查实际请求参数及最终行。"
}
~~~

默认一次调用等到结束。timeout_ms 留空。wait=false 后台派发，使用 zcode_task_inspect(view=wait, task_id) 恢复。自动压缩在记录保存后发起，auto_compact=false 可关闭。Hub 调用中断时，按回执的 inspect 参数查任务状态和尝试次数。桌面送达未确认时，按回执的 reconcile 参数对账。model 和 effort 取自 view=models，原生 goal=true 沿用会话设置。

任务绑定设备、会话和工作目录。通过后才能推进严格模式下的依赖任务。中断时读取当前 version，再用原 task_id 与 session_id 恢复。审查方法见 [独立审查](REVIEW-PROTOCOL.md)。
