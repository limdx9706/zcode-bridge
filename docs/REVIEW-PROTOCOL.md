# 主 Agent 独立验收

主 Agent 对照任务书审查交付，判断能否合并。执行者的总结是需要核实的声明。

## 读本轮结果

1. 用 `zcode_task_inspect(view=contract, task_id)` 读任务书。
2. 读 `evidence.increment`：仓库、from、to、files、preexisting（派发前已有改动）、untracked、previews。单文件 `more` 表示预览截断。增量中有未完整展示的文件时，`next_action=read_full_diff`，按 `increment.review.files` 补读；`omitted` 大于零时先在仓库列出剩余路径。
3. 在对应仓库读完整改动。START 取 increment.from。

```sh
git rev-parse HEAD
git status --short
git diff --stat "$START" --
git diff "$START" -- "$FILE"
```

新文件直接读。返工时从上一轮的 to 开始，只读这一轮的变化。远端仓库由主 Agent 通过可用的访问方式核对同一版本。

## 恢复执行记录

等待失去输入边界后，任务进入 `tracking_lost`。用原任务的 `view=evidence` 或 `view=wait` 恢复。Bridge 校验桌面终态、工作区、会话、原输入与后续消息，恢复结果用 `recovered_from` 标明原因。任务仍有活动或无法确认归属时，按 `reason` 核对原会话历史。只有拿到当前尝试的 `review_id` 后才进行验收或返工。

## 交付记录

客户端重启或收到 review-stale 后读取 view=evidence，核对最新变更后提交判断。返工后重新记录本轮读取的结果。

## 核实测试

`evidence.refs` 是通过的测试，`failed` 是失败的，`missing` 是需要主 Agent 核实的项，`test_reports` 是 Bridge 从本机日志读到的汇总。日志结果登记在任务记录上：`refs` 和 `failed` 里对应的引用形如 `log_…`，验收时直接填写。用 `zcode_task_inspect(view=execution, task_id, ref)` 读命令的完整输出，用 `view=evidence` 恢复审查记录，重启后用 `view=list` 找任务。

Bridge 自动关联当前验收版本、测试报告和本次打开的执行结果。仍列在 `missing` 里的测试由你补测，使用 reviewer_tests，填写 command、revision、exit 和 summary。验收理由写清楚读过的差异、测试和结论。

## 审查顺序

1. 需求。每条要求对应到实现它的代码和证明它的测试，指出缺失、多出和改变的行为。
2. 质量与边界。错误处理、并发与重试、持久化数据、资源释放、调用方兼容，以及 edge_cases 和 compatibility 里的条件。
3. 验证。测试跑的是真实行为，结果属于最终版本，跳过或未验证的部分如实写明。

任务书没有写到的行为，按功能的合理使用者会期待的结果判断。考虑过后判定不在本单范围内的行为，连同理由写进验收说明或告诉用户。

## 分级与结论

| 级别 | 内容 | 处理 |
|---|---|---|
| Critical | 程序错误、资金或数据算错、功能损坏、越权 | 返工 |
| Important | 要求缺失、错误处理薄弱、测试缺口、有风险的偏离 | 返工 |
| Minor | 风格、小清理、文档 | 写进验收说明，继续或另立一单 |

用 `zcode_task_review` 提交 task_id、decision 和 checks。每项填回执里该项的 id、pass 或 fail、理由和证据引用，理由里写明读过的文件和行为。跳过时填 skip 和明确的用户授权 authorization。

- 可以合并时选 `accepted`，再推进依赖阶段。
- 需要返工时选 `changes_requested` 和 `rework=true`。fail 项的 reason 写文件、触发条件、实际结果和预期结果。`fix: {requirements, tests}` 写这一轮要增加的要求和测试。Bridge 沿用原任务书派发修复并等待，返回新的 increment。审查新的增量，确认问题关闭。
- 需要业务决定时选 `changes_requested` 并写明问题，确定后用同一 task_id 和当前 version 派发更新后的任务书。
- 这一单不再继续时选 `abandoned` 并写 reason。任务结案，不再占用会话，依赖它的任务保持等待。

严格模式校验本次任务、版本、测试记录和各项判断。收到 invalid-check 时按 expected_checks 里的 id 更正。遇到 review-required 时根据 check_gaps 核实缺项。


## 执行记录与返工

执行历史用 view=execution。q 搜索工具、命令、路径、状态或浏览器结果。refs 批量展开最多 20 条，带 next_offset 的结果可用 ref 和 offset 继续读取。返工保留此前的修复要求。

普通任务派发和 rework=true 返工可传 model，取 view=models 的 provider/model 标识，选择本次执行模型。省略时沿用桌面选择。思考档位用 effort 选择，值取同一目录里该模型的 efforts：与 model 一起给出时选择模型和档位，只给 effort 时作用于会话当前使用的模型，省略时用该模型的默认档位。任务记录和回执带回本次使用的 model 与 effort。Goal 使用会话模型和档位。
