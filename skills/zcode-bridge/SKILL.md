---
name: zcode-bridge
description: Delegate development to ZCode, recover a task, review execution evidence, or interact with an existing ZCode desktop conversation. 让 ZCode 开发、拆单、验收、返工或恢复任务。
---

# ZCode development

## 安装 Agent 的首要任务

识别当前宿主、版本、启动方式、实际配置文件和覆盖优先级。结合本机帮助、官方文档、对应版本源码和 Issues，查清工具总超时、空闲超时、进度通知与后台唤醒。目标是一次调用连续等待三小时，期间由程序跟踪任务。

先备份并预览 `zcode-bridge setup --client CLIENT --dry-run`，应用后运行 `zcode-bridge doctor --client CLIENT`。自定义宿主直接注册 `zcode-bridge mcp`，将工具和空闲预算配置到至少 10860 秒，保留更长设置。用服务环境变量 ZCODE_CLIENT_TIMEOUT_MS 传入实际毫秒上限，配置变更时更新 ZCODE_CONFIG_REV。变量只声明能力，宿主上限由宿主自身配置。

重载后通过宿主调用 zcode_task_inspect(view=probe, timeout_ms=1000)，再以 view=probe 和返回的 ref 确认。按需验证 360000 和 10800000 毫秒。分别报告配置值和实测时长。用 device_status 检查连接，核对设备和工具发现。失败时定位覆盖配置、传输中断或版本限制，尝试修复和可靠异步唤醒，列出已验证结果与剩余限制。显式 wait=false 可后台派单。


## 开发协作

主 Agent 负责调研、设计、派单和独立验收，对结果负责。ZCode 按任务书完成开发、自测和总结。

1. 定位。用 zcode_task_inspect 的 list 找任务，open_only=true 看未结项。用 status 和 task_id 查当前状态。通过 devices、sessions 找到原设备和会话，history 查看会话，execution 查看本次执行。models 支持 q 搜索和 session_id 查询当前选项。
2. 调研与设计。按[调研方法](references/research.md)读代码、历史和相关文档，说清现状、改动范围、必须保持的行为、目的、非目标和方案。
3. 写任务书。按[任务书写法](references/task-contract.md)写清独立可执行的 task、自测 self_test 和主审核对点 acceptance，task 用用户的口吻、以“我”来写。通过 zcode_task_submit 一次派发一个独立结果。task_id、session_id、workspace、task、self_test 和 acceptance 同级填写。
4. 等待。派发的这一条调用挂到任务结束并自动压缩，timeout_ms 留空，调用挂起期间就是等待。后台执行用 wait=false。中断后按[恢复步骤](references/recovery.md)用一次调用续等，送达未知先对账。宿主无法长时间等待时（等待被提前掐断、回执为 unknown，或预算远小于任务时长），不连续续等：派单后直接结束回合，向用户汇报 task_id、目前没有在等待和恢复方式。
5. 验收。按[验收方法](references/review.md)对照任务书读完整差异和测试，逐项判断。用 zcode_task_review 的 review 写明判断。有具体缺陷时提交 changes_requested、rework=true 和 fix，工具派发修复并等待。可以合并的结果选 accepted，再派发下一单。

