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

## 核实测试

`evidence.refs` 是通过的测试，`failed` 是失败的，`missing` 是需要主 Agent 核实的项，`test_reports` 是 Bridge 从本机日志读到的汇总。用 `zcode_task_inspect(view=execution, task_id, ref)` 读命令的完整输出，用 `view=evidence` 恢复审查记录，重启后用 `view=list` 找任务。

missing 里的测试由主 Agent 读报告或亲自运行，再在 `zcode_task_review` 里用 `reviewer_tests` 记录，例如 `[{"command":"mvn -o test","revision":"a71d246","exit":0,"summary":"Tests run: 94, Failures: 0, Errors: 0"}]`，引用时写 `reviewer:0`。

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

用 `zcode_task_review` 提交 task_id、review_id、decision 和 checks。每项写 id、pass 或 fail、理由和证据引用，理由里写明读过的文件和行为。跳过某项时用 skip 并记录用户的明确授权。

- 可以合并时选 `accepted`，再推进依赖阶段。
- 需要返工时选 `changes_requested` 和 `rework=true`。fail 项的 reason 写文件、触发条件、实际结果和预期结果。`fix: {requirements, tests}` 写这一轮要增加的要求和测试。Bridge 沿用原任务书派发修复并等待，返回新的 increment。审查新的增量，确认问题关闭。
- 需要业务决定时选 `changes_requested` 并写明问题，确定后用同一 task_id 和当前 version 派发更新后的任务书。
- 这一单不再继续时选 `abandoned` 并写 reason。任务结案，不再占用会话，依赖它的任务保持等待。

严格模式校验任务归属、当前审查版本、测试记录和各项判断。验收项的 evidence 填 `evidence.refs` 里的测试引用或 `reviewer:N`。缺项或引用失效时返回 review-required，`missing_checks` 列出验收项，`check_gaps` 写明每一项还缺什么，例如 `unknown-evidence` 加上不被接受的引用。

