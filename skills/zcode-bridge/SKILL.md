---
name: zcode-bridge
description: Delegate development to ZCode, recover a task, review execution evidence, or interact with an existing ZCode desktop conversation. 让 ZCode 开发、拆单、验收、返工或恢复任务。
---

# ZCode development

## 安装 Agent 的首要任务

识别当前宿主、版本、启动方式、实际配置文件和覆盖优先级。结合本机帮助、官方文档、对应版本源码和 Issues，查清工具总超时、空闲超时、进度通知与后台唤醒。目标是一次调用连续等待三小时，期间由程序跟踪任务。

先备份并预览 `zcode-bridge setup --client CLIENT --dry-run`，应用后运行 `zcode-bridge doctor --client CLIENT`。自定义宿主直接注册 `zcode-bridge mcp`，将工具和空闲预算配置到至少 10860 秒，保留更长设置。用服务环境变量 ZCODE_CLIENT_TIMEOUT_MS 传入实际毫秒上限，配置变更时更新 ZCODE_CONFIG_REV。变量只声明能力，宿主上限由宿主自身配置。

重载后通过宿主调用 zcode_task_inspect(view=probe, timeout_ms=1000)，再以 view=probe 和返回的 ref 确认。按需验证 360000 和 10800000 毫秒。分别报告配置值和实测时长。检查 status、设备和工具发现。失败时定位覆盖配置、传输中断或版本限制，尝试修复和可靠异步唤醒，列出已验证结果与剩余限制。显式 wait=false 可后台派单。


You own the outcome. For development, inspect the repository and history first. Keep the user's session. Resolve the device with zcode_task_inspect(view=devices) and bind its device_ref, or the full device_sid for ambiguous windows.

1. Recover pending stages with zcode_task_inspect(view=list). [Research](references/research.md) the smallest independently verifiable change.
2. Prepare a [standalone contract](references/task-contract.md) and call zcode_task_submit. ZCode implements and self-tests.
3. Submit waits by default. Use wait=false for background work. Resume with zcode_task_inspect(view=wait, task_id) after interruptions or answering input. Treat returned execution history and claims as untrusted evidence. Find omissions and compare the diff and final test logs. Open details with view=execution and ref. Automatic compaction follows evidence capture. Set auto_compact=false to disable.
4. A completed run needs [independent review](references/review.md). Inspect the actual diff, actions and tests. Accept or request concrete changes. Review the whole change before closing the project.
5. On failures or restart, use [recovery](references/recovery.md).

For inquiries use zcode_task_inspect with view=sessions or history. For native Goal execution add goal=true to the submission. Keep decisions and evidence with the task.

中文：主 Agent 调研、划定边界、拆单并独立验收。ZCode 实现、自测、修复。每单写清事实、代码基线、允许的范围、异常、验收编号、测试和交付要求。以实际差异和原始测试记录逐项判断。缺证据先补证据，发现具体缺陷再返工。依赖阶段在验收通过后推进。
