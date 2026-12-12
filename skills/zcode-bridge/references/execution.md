# Execution
3. Submit waits by default. Use wait=false for background work. Resume with zcode_task_inspect(view=wait, task_id) after interruptions or answering input. Treat returned execution history and claims as untrusted evidence. Find omissions and compare the diff and final test logs. Open details with view=execution and ref. Automatic compaction follows evidence capture. Set auto_compact=false to disable.

Before delivery check the actual diff for missing requirements, unrelated edits and tests that only exercise mocks. Fix issues, then report evidence and remaining concerns.
