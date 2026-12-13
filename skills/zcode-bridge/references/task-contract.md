# 任务书

为「手里只有仓库和这份文字」的实现者写任务书，用 zcode_task_submit 发送。写你已经决定的内容：文件、名字和签名、取值、测试和命令。局部实现细节留给实现者。ZCode 收到 goal、intent、facts、scope、approach、requirements、边界、plan、tests 和一句总结要求。checks 留在你手里，用于验收。

| 字段 | 内容 |
|---|---|
| goal | 一句话说明结果 |
| intent | 为什么做，成功是什么样 |
| non_goals | 这一单不做的内容 |
| facts | 现状，带文件路径和版本；复现步骤；相关历史 |
| baseline | workspace（会话根目录）、repository（Git 根目录）、branch、head，dirty 写已有改动 |
| scope | 涉及的文件和模块 |
| approach | 选定的方案和理由 |
| requirements | 行为规则，一条一项，写触发条件和结果 |
| plan | 按开发顺序排列的任务 |
| edge_cases、compatibility、blockers | 高风险任务必填 |
| tests | 在最终版本上证明任务的命令 |
| checks | 验收项名称字符串数组，名称唯一 |

资金、权限、持久化数据、并发和部署属于高风险，写 risk=high，并提供 intent、non_goals 和 approach。

## plan 的写法

每个任务有 title、files、interfaces 和 steps，以一个可以测试的结果收尾。只做验证的任务没有接口约定，interfaces 写空列表或省略。

- files：确切路径，标明新建、修改或测试。
- interfaces：后续任务要用到的签名、名字和取值。
- steps：一步一个能检查结果的动作。测试步给出测试名和它检查的条件与预期值。代码步给出签名、所在文件和需求定下的取值。验证步给出命令和代表通过的输出。

一步写完的标准是，实现者只能写出一种合理的东西。「处理各种边界」什么都没决定。每条要求都对应到一个任务和一个测试。需求隐含的每类输入和失败情形，都在负责那段代码的任务里有对应的测试。跨任务的名字和签名保持一致。任务书比它描述的代码短。

## 测试结果要能读到

桌面执行记录里没有退出码，输出很长时会被截断。让测试结果可读：命令输出里保留一段简短汇总，或把完整输出写到绝对路径的日志文件，例如 `mvn -o test > /tmp/record-full.log 2>&1`。汇总写出通过和失败的数量，例如 `35 passed, 0 failed`，检查类工具写 `0 problems, 0 errors, 0 warnings` 或 `Found 0 errors`。Bridge 读取命令输出和本机日志文件，并列出它无法判断的项。

## 发送前自查

对照设计读一遍任务书：每条要求有任务和测试，名字在各任务间一致，测试证明真实行为，边界写清楚了。补上缺的部分再派发。

派发被 invalid-contract 退回时，回执的 missing 指到要改的位置，例如 plan[2].title 是计划第 3 个任务缺标题。改完这一处后原样重发。

