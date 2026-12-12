# Contract
Pick a task_id and bind device and session. Include dependencies in depends_on. Supply contract with goal, facts (paths and evidence), baseline (workspace from session, repository for a nested Git root, branch, head, dirty), scope, requirements, edge_cases, tests, checks [{id, title}], and blockers. Write in the project owner's voice. Each criterion names a trigger and visible outcome. Include compatibility, exclusions, data safety and stop conditions proportional to risk. State where to write logs. A fresh implementer should need only this text and named repository files. For rework keep the same task, reference the review and update the baseline.

Carry story IDs through acceptance and dependencies. Parallel work needs separate write sets and no unmet dependency.
