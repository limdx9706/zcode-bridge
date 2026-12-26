# Recover a task

Use `zcode_task_inspect`. Find unfinished work with `view=list, open_only=true`. Use `view=status, task_id` for one task. Include the device when two devices share its name.

- **Working or tracking_lost** — Call `view=wait, task_id` once with the default budget. Bridge follows the operation or reconstructs the turn from its history. Check `recovered_from` and the returned state. An interrupted or blocked turn keeps that state.
- **Wait cancelled** — Execution continues. Resume the same task. For terminal-replaced, release the competing connection first.
- **task-result-unconfirmed** — Use the receipt’s `inspect` arguments to check the task before deciding whether to write again.
- **send-unconfirmed** — Use `view=reconcile` with the receipt’s session_id and command_id.
- **inspect_history** — Read the reason and relevant session history. Verify the input and last reply belong to this attempt.
- **Provider limit** — Read `view=execution` and `view=contract`. Preserve the project, brief, accumulated fixes and checks. Resume with the same task_id, session_id, current version and a model from `view=models`.
- **Delivery awaiting review** — Read `view=evidence` once to restore review binding after restart.

If the host repeatedly ends calls early, report the existing task_id and resume step, then finish the turn. For future work on this host use `wait=false` until long calls are verified.
