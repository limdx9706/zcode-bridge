---
name: zcode-bridge
description: Delegate development to ZCode, recover a task, review execution evidence, or interact with an existing ZCode desktop conversation. 让 ZCode 开发、拆单、验收、返工或恢复任务。
---

# ZCode development

You own the outcome. For development, inspect the repository and history first. Keep the user's session. Resolve the device with zcode_list_devices and bind its device_ref, or the full device_sid for ambiguous windows.

1. Recover pending stages with zcode_task_list when available. [Research](references/research.md) the smallest independently verifiable change.
2. Prepare a [standalone contract](references/task-contract.md) and call zcode_task_submit. ZCode implements and self-tests.
3. Keep the operation_id. Call zcode_wait once with the supported long budget (normally timeout_ms 10800000). [Execution](references/execution.md) covers interruptions.
4. A completed run needs [independent review](references/review.md). Inspect the actual diff, actions and tests. Accept or request concrete changes. Review the whole change before closing the project.
5. On failures or restart, use [recovery](references/recovery.md).

For ordinary conversation or older servers use zcode_send_message(wait_seconds: 0), then the same wait pattern. Carry the contract in text and review independently if task tools are unavailable. For a read-only request use only the requested history and repository evidence.

中文：主 Agent 调研、划定边界、拆单并独立验收。ZCode 实现、自测、修复。每单写清事实、代码基线、允许的范围、异常、验收编号、测试和交付要求。以实际差异和原始测试记录逐项判断。缺证据先补证据，发现具体缺陷再返工。依赖阶段在验收通过后推进。
