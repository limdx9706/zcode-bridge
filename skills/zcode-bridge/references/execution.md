# Execution
Use one operation per attempt. Use the explicit long timeout within client limits. Omitting timeout_ms gives 45 seconds. On working or a background checkpoint, continue the same handle. Do not sleep and poll history. Resolve input_required with zcode_resolve_interaction, preserving offered IDs. Use zcode_task_inspect(view=evidence) on completion. Open execution events by ref for actual command output. Keep task_id and current version for rework.

Before delivery check the actual diff for missing requirements, unrelated edits and tests that only exercise mocks. Fix issues, then report evidence and remaining concerns.
