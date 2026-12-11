# zcode-bridge

A portable CLI and stdio MCP server for existing ZCode desktop conversations. Use the official relay directly, or share one connection through a self-hosted hub. Requires Node.js 22+, desktop Web Remote Control, and Chrome for sign-in.

## Install from the source package

```sh
git clone https://github.com/limdx9706/zcode-bridge.git
cd zcode-bridge
npm pack && npm install --global ./zcode-bridge-*.tgz
zcode-bridge login --link '<official desktop remote-control URL>'
zcode-bridge mcp-config --transport direct
```

### For AI agents

One command wires this server into the machine's MCP client. It is idempotent (re-running with no changes writes nothing and creates no new backup) and prints which file changed, which keys, and the backup path:

```sh
zcode-bridge mcp-config --client codex --apply        # Codex CLI (~/.codex/config.toml; text-level TOML edit, comments kept)
zcode-bridge mcp-config --client claude-code --apply  # Claude Code (~/.claude.json; timeout field in milliseconds)
zcode-bridge mcp-config --client cursor --apply       # Cursor (~/.cursor/mcp.json)
zcode-bridge mcp-config --client gemini-cli --apply   # Gemini CLI (~/.gemini/settings.json)
```

Without `--apply` it only previews the target file and the entry that would be written. The write touches only command/args/tool-timeout (timeout derives from the wait bound, default 3 h; the `timeout_ms` bound is `ZCODE_WAIT_MAX_MS`) and contains no auth token. An existing `zcode_bridge` entry keeps every other key; other servers and comments are untouched; a `<file>.bak-<timestamp>` backup is written first. The copy-paste route below remains as a fallback.

Copy the generated configuration into your MCP client. For Codex TOML, add `--format toml`. The configuration uses absolute local paths. You can also run `node bin/zcode-remote.mjs` from this source checkout. The `zcode-remote` alias remains available.

```json
{"mcpServers":{"zcode_bridge":{"command":"zcode-bridge","args":["mcp","--transport","direct"]}}}
```

## Transports and tools

`--transport direct` uses saved official credentials and releases each connection after the operation. `--transport hub` uses the paired HTTP hub. Default `auto` preserves an existing hub pairing and otherwise selects direct. Partial pairings produce an error. `ZCODE_TRANSPORT` supplies a default. Failed calls never switch transports or resend a message automatically.

For one-time code pairing, first deploy a Hub version with this feature. On the Hub server run `docker exec zcode-bridge-hub node hub/pair-code.mjs`. On the new computer run `zcode-bridge pair --hub https://your-hub.example --code` and paste the code when prompted. A code expires after 10 minutes, is single-use, and is invalidated by a Hub restart. Treat it as a secret. HTTPS is required except for loopback tests. This grants the shared tool token, so revoking that token affects all clients using it; individual device revocation is not supported. Existing unrelated Hub configurations are not overwritten.

The legacy administrator-token flow remains available: `zcode-bridge pair --hub https://your-hub.example < /path/to/admin-token`, then `zcode-bridge login --push`. Existing `hub.json` and `codex-token` files remain compatible. Alternatively set `ZCODE_HUB_URL` and `ZCODE_HUB_TOKEN` in the client environment. Model discovery and creation need hub 0.3.0. The five newer tools (interaction answers, device selection, stop, archive/pin) and the `device` / `include_state` parameters need hub 0.4.0; device renaming (`zcode_rename_device`), instance-scoped selection (`zcode_select_device`) and `device_ref` identifiers need hub 0.9.0 (capability bits `deviceRename` / `deviceRoutingV2`). Newer capabilities fail with `hub-upgrade-required` on older hubs instead of falling back to direct or silently using the default device.

The tools are `zcode_status`, `zcode_list_sessions`, `zcode_read_session`, `zcode_send_message`, `zcode_list_models`, `zcode_create_session`, `zcode_resolve_interaction`, `zcode_list_devices`, `zcode_rename_device`, `zcode_select_device`, `zcode_stop_session`, `zcode_archive_sessions`, `zcode_pin_session`, `zcode_wait`, `zcode_hub_update`, plus `zcode_goal_get` / `zcode_goal_set` / `zcode_goal_pause` / `zcode_goal_resume` / `zcode_goal_clear` (MCP only). `zcode_read_session` accepts `include_state` to return pending interactions and `canStop`.

### Multiple devices (R20, 0.9.0)

- `zcode_list_devices` lists every accessible device: `device_ref` (stable identity), `device_mid`, `device_sid`, `display_name`, `alias`, `online_state` (online/offline/unknown — unknown means discovery failed, not offline), `is_default` (the transport default) and `is_selected` (this instance's selection). Multiple windows on one machine list all of them under `connections`; session operations then require an explicit `device_sid` (`device-window-ambiguous` with candidates otherwise).
- Selection priority is fixed: the call's `device` argument → `zcode_select_device` (changes only this MCP instance's default; never the hub-wide default, other clients, or persisted config) → startup configuration (`ZCODE_DEVICE`, falling back to the legacy `ZCODE_HUB_DEVICE`) → the transport default target. Invalid/offline/ambiguous targets fail explicitly (`device-not-found` / `device-ambiguous` / `device-offline`) and never fall back to another device.
- `zcode_rename_device` sets a display alias (`--name ''` clears; 1–64 code points; control characters rejected). The alias is display-only and **never a routing key** — pass `device_ref` / full `device_mid` / full `device_sid`; names and short codes are not lookup keys. Scope: hub transport edits the hub-shared alias (`scope=hub`), direct edits a local file (`scope=local`); the two never sync. `if_revision` is an optimistic lock; conflicts return `metadata-conflict` with the current value. The phone page's device list has a "manage device names" entry that edits the same aliases.
- `zcode_wait` binds to the handle's originating device: without `device` it waits exactly on the handle target (ignoring instance selection, environment defaults, and later changes to the saved link); with `device` it only verifies (mismatch → `operation-device-mismatch`). A sends → switch to B → wait still waits on A.
- **direct is multi-device too**: account-level discovery (no saved link or WS required); without a saved link and exactly one online account device it is auto-selected, with several devices you must choose first (`device-selection-required`). Remote devices are verified against the account list before a synthesized official link is connected; the saved link's local-machine check remains only for login/saveLink.
- Every session-class receipt carries the resolved `device` object (`device_ref` / `display_name`); same session_id/workspace strings on different devices are fully isolated, and Windows workspace paths pass through as opaque remote strings. Interaction answers must be one of the offered options (`invalid-option` otherwise, with the options attached): permissions take an `optionId`, form questions (AskUserQuestion) take an option `value`, and multi-select or multi-question forms take several options (MCP `options`, repeated CLI `--option`; use `questionIndex:value` when values repeat across questions). CLI equivalents:

```sh
zcode-bridge status
zcode-bridge list --q 'title' --limit 20
zcode-bridge models --transport direct
zcode-bridge create --transport direct --workspace /path/to/project --model provider/model --text 'Hello'
zcode-bridge history --session sess_ID --limit 20 --full
zcode-bridge send --session sess_ID --text 'Continue' --mode send --wait 60
zcode-bridge devices
zcode-bridge history --session sess_ID --state
zcode-bridge resolve --session sess_ID --interaction it_xxx --option continue
zcode-bridge stop --session sess_ID
zcode-bridge pin --session sess_ID
zcode-bridge archive --session sess_ID --session sess_OTHER
```

Creation starts one real model response. Discover the exact provider/model identifier first. Optional `--request-id UUID` determines `sess_UUID`; if creation is unconfirmed, inspect that session before retrying. Omitting the mode (or `auto`) follows the session's own interaction setting: sent immediately when idle; during a run it steers when the session is set to guide and queues otherwise (on hub transport the hub holds the input). The receipt's `mode` is the delivery actually used and `routing` is the session's own route. Explicit modes are `send` (idle), `queue`, and `guide` (active-turn steering). Waiting is limited to 0–300 seconds and does not cancel an accepted input on timeout. A single response does not establish completion of a development Goal.

### Long-task waiting (send → wait → resume the same handle)

Every accepted `send` returns a stable `operation_id` handle (even with `wait_seconds: 0`):

1. `zcode_send_message` (suggest `wait_seconds: 0`) → save `operation_id`;
2. `zcode_wait` (CLI `wait --operation op_…`, default budget 45s; `timeout_ms` upper bound defaults to 10800000 = 3 h, adjustable via `ZCODE_WAIT_MAX_MS` — a single call can cover a whole long task instead of polling in 120 s slices) → returns `status`: `completed` (with this run's final reply, truncated with an explicit flag when long — read the full text via `zcode_read_session`), `input_required` (with `pending`; answer via `zcode_resolve_interaction`, then keep waiting on the same handle), or `working`;
3. `status: working` with `wait_timed_out: true` only means the wait budget ran out while execution continues — keep calling `zcode_wait` with the **same handle**. Never resend the task, repeatedly read the conversation, or poll business files instead. The handle's tracking limit is anchored on the **last caller wait** (default 3 h, same source as the wait cap via `ZCODE_WAIT_MAX_MS`): as long as callers keep resuming the same handle it stays tracked across any number of resumes; a handle left un-waited for the limit turns `unknown` (`unknown_reason: stale`) and further resumes are refused.

**The budget is guaranteed**: one wait returns within the budget plus a grace period (10% of the budget, clamped to 3–20 s) — even when the hub does not answer, it returns `working + wait_timed_out` or `unknown + upstream-unreachable` instead of hanging. A failed turn (including a provider 503 that ends with an empty reply) returns `failed` with `last_error`.

**Meaning of `completed` (R18)**: the turn triggered by this input has ended **and** the session holds no in-flight work this task left behind (background shells / subagents / an active goal). Auto-wake turns triggered by background notifications are waited through; `turns` counts the turns covered and `background` lists the background works seen. Two early returns (neither is terminal, never resend):

- `status: working` + `checkpoint: background-running` — a background task is still running (e.g. a never-exiting `npm run dev &`; wait cap defaults to 45 min via `ZCODE_WAIT_BACKGROUND_MAX_MS`). Resuming on the same handle grants another full cycle.
- `status: stalled` + `stall_reason: background-result-unconsumed` — a background work finished but ZCode was not woken to consume the result (default 5 min via `ZCODE_WAIT_BACKGROUND_CONSUME_MS`). Send a short nudge message, then resume on the same handle.

Known limit: `zcode_read_session` returns at most the desktop history window (~77–80 rows measured); older rows need rowsRange paging (out of scope this round). The wait engine does not depend on a bigger window: once the input row scrolls out, slicing continues from its recorded timestamp anchor (`input_created`).

`mode=queue` handles share the hub's deferred dispatcher across the phone WS2 route, the phone REST compatibility route, codex, and direct transport (`delivery: deferred`, `queue_item`, plus a top-level `queue_position` assigned at registration in per-session registration order; after a cancel, resend, or dispatch, the remaining positions are renumbered immediately, and the resend receipt carries `queue_position` too). The hub sends them once the session is idle, in registration order per session, preserving the original command/input ID; `waiting_on: deferred` means still queued; when the session is idle at send time the hub dispatches immediately instead (`delivery: startNow`, no `queue_position`, and the direct receipt states it was sent right away). The phone's "Hub queue" panel lists undispatched items with position/status/attachment count/text preview and can cancel an item before dispatch, or resend or dismiss one whose dispatch failed permanently (dismiss removes the entry from the panel; the handle keeps its failed state as fact); the panel polls every 2 s only while open, or while queued/failed items are known to remain after closing, and makes zero requests when the panel is closed and the queue is empty. After a cancel or resend it refreshes immediately, so the remaining items' position labels update at once (no fetching between page load and the first panel open; opening the panel refreshes). The REST equivalents are `GET /v1/hub-queue`, `POST /v1/hub-queue/cancel`, and `POST /v1/hub-queue/resend`, scoped to the originating target and registering role (the admin token may act across roles; the phone only handles its own items; dispatched items cannot be cancelled, and non-failed items cannot be resent). After cancellation, `zcode_wait` on the same handle reports `status: cancelled`. In direct transport only queueing and its handle go through a paired hub for the same device; all other operations stay direct. Without a paired hub, explicit queueing returns `hub-required-for-queue`; a hub without the current device returns `hub-device-mismatch`. Neither falls back to the desktop queue. `guide` remains an in-turn steer; `auto` follows the session's own routing, which the hub resolves. The desktop's native queue can still hold inputs sent in ZCode: `status: stalled` + `stall_reason: queue-held` or `queue-stuck` reports that the input has not started; `cause: session-goal` names a desktop goal record holding that queue, and the snapshot `goal` field is informational. Send failures: `upstream-reconnecting`, `send-unconfirmed` (with `command_id`, check history before resending), and `desktop-queue-pending`.

`mode=guide` handles: guide steers the current turn, so its handle waits for the tail of the turn after the steer point up to the next input — not a standalone reply to the steer. Interjections into a running turn (UI messages or `guide`) never end the turn: the task's own handle keeps waiting until the turn really ends and returns its last output. A handle's result is the last output of its own run (its turn, the interjections inside it, and continuation turns woken by the background work it left behind): when a queued task and an earlier task's background continuation interleave, each handle returns its own. Terminal states are reported distinctly (`completed` / `cancelled` / `failed` with `last_error`); a desktop-interrupted turn is never reported as completed, and desktop unreachable (consecutive read failures) returns `status: unknown + error: upstream-unreachable` with the handle resumable.

Waiting is read-only: it starts no model turn, changes no collaboration mode, and never stops execution (use `zcode_stop_session` to stop). A task is delivered exactly once; repeated waits on the same handle return the cached result; caller disconnect (MCP EOF / HTTP abort) cancels that wait without touching the execution.

### Upgrading the hub

A protocol-compatible desktop upgrade (e.g. 4.1.x → 4.2.x) needs no hub change — the hub reconnects automatically once the desktop is back (watch `upstream.lastLostAt/lastError/reconnectAttempts/nextRetryAt` on `/v1/status`). When a protocol upgrade is required:

```sh
zcode-bridge upgrade --check          # read-only: local repo / hub / desktop versions + compatibility + deployable update?
zcode-bridge upgrade --dry-run        # read-only preview: rsync -azn lists files that would change (works for equal/downgraded versions too; nothing is deployed)
zcode-bridge upgrade --yes            # deploy: target verification → SSH identity binding → rsync sync → deploy/deploy.sh → health check → release-cleanup
```

The sync list matches the manual command in [docs/LOCAL-OPERATIONS.md](docs/LOCAL-OPERATIONS.md) (`lib vendor hub deploy bin mcp web .dockerignore README.md`, excluding `hub/.env`, `hub/*.token`, `hub/codex-token`, `hub/phone-token`, `data/`); `--ssh` / `--remote-dir` override the target (defaults `tencent`, `/opt/zcode-bridge`). MCP entry: `zcode_hub_update(action: check)` is read-only and always available (`dry_run: true` attaches the would-change list); `action: deploy` requires `ZCODE_ALLOW_HUB_DEPLOY=1` (set only after explicit user authorization).

Deploy safety (0.8.4): before any rsync (previews included) a read-only **SSH identity binding (preflight)** runs — the remote reads the management token of the deployment directory (`hub/admin.token`, or `ZCODE_HUB_ADMIN_TOKEN` in `hub/.env`) and returns only its SHA-256 fingerprint, which is compared against the fingerprint of the locally paired hub token. On mismatch, missing remote file, SSH failure, or option-injection-shaped arguments it fails with `upgrade-incorrect-hub` — zero rsync, zero deploy (the token itself never enters argv or logs). After deploying, the server's `release-cleanup.sh` runs automatically (only if present; any cleanup failure is reported in `cleanup` without changing the successful deploy result).

### Production measurements (real desktop, 2026-12-09)

- Desktop RPC latency baseline: history reads ≈3 s (measured 2.8–3.8 s), authoritative state reads (attach→detail→detach) ≈5 s (measured 4.7–5.6 s) — the wait engine's adaptive budget is calibrated against these.
- A single `zcode_wait(timeout_ms=10800000)` blocks until the task finishes: measured 31 s (summarize 3 files) and 249 s (long cross-session task); no polling and no history reads while waiting.
- Hub background sweeper: drives a task to `completed` within 40 s with no caller attached; afterwards the same handle answers `zcode_wait` in 70–100 ms from cache. Zombie handles (boundary scrolled out / long no-progress) are auto-marked `unknown` with a reason instead of stalling the sweeper.
- When the budget runs out (e.g. the default 45 s against a longer task) it returns `working + wait_timed_out`; keep waiting on the same handle.

### Native Tasks (SEP-2663 `io.modelcontextprotocol/tasks`, experimental)

MCP clients handshake with protocol `2026-07-28`, declare `io.modelcontextprotocol/tasks` in `capabilities.extensions`, and send `zcode_send_message` calls with the same extension id in `_meta` to run them as tasks — the server answers with a flat `CreateTaskResult` (`resultType: 'task'`, `taskId` (= operation_id), `status`, `ttlMs`, `pollIntervalMs`), then `tasks/get` / `tasks/cancel` (also with `_meta`) poll and cancel; a completed task carries the final tool result inline (content + structuredContent from the same payload). Clients that did not negotiate, or negotiate older protocol dates, see zero change: the same call returns inline as usual. `tasks/update` is not supported (answer session input via `zcode_resolve_interaction`, then re-poll `tasks/get`). `tasks/cancel` only detaches task tracking; the underlying execution is untouched.

Completion events (W08): when the creation request carries `_meta.progressToken`, the server pushes `notifications/progress` once the task is observed terminal (token echoed back; recoverable reference = taskId). **Layered claims**: this is a server-side notification; whether a host auto-wakes its agent after the turn depends on each harness consuming it — verified only against this repo's own stdio e2e client (notification arrives, tasks/get returns the result). No third-party harness was tested for auto-wake and no promise is made. The pinned FastMCP reference client is itself poll-driven (fastmcp 789e88 client.py:249), which is not evidence of solved cross-harness auto-wake. Handles are per transport: hub handles persist to `DATA_DIR/operations.json` (resumable after a hub restart; handles whose send ack was never confirmed load as `unknown` — verify the session manually, no auto-resend), direct handles persist to the local credential directory (valid across calls inside one MCP server process). This version drives waits with server-side bounded-backoff lightweight status queries (summary-level, not full-history polling); completion = the assistant message inside this input's boundary went quiet with tools finished, plus one authoritative snapshot with no pending interactions and nothing running. A normal turn reply is not claimed as a development Goal completion (Goal scope is out of scope for now).

History resolves the workspace from the desktop service without accessing a local SQLite database. `--full` returns original message fields; summaries include text, tool names/statuses and reasoning character counts. Limits are 1–200 but the current native upstream window is at most 100 messages. `totalMessages` counts visible messages returned in that window, not all persisted history.

Direct calls serialize per target (account + device + window): a long wait on device A does not block reads or sends on device B, and metadata/selection/list operations never queue behind connections; operations on the same target still serialize. Separate processes, the official remote-control webpage and a persistent hub still share the same desktop's single terminal slot (`terminal-replaced` returns explicitly and never steals back; concurrent use of different devices is unaffected). Prefer a shared hub for multiple clients. Credential files default to `~/.ydt/zcode-remote/`, overridable with `ZCODE_REMOTE_HOME`. Use `--chrome` or `ZCODE_CHROME` for a custom Chrome executable. macOS/Linux/Windows default-path discovery is provided; live desktop sign-in and conversation checks were performed on Intel macOS 15. Desktop protocol compatibility is auto-detected: `zcode_status` / `zcode_list_devices` carry a `compatibility` field (supported / unverified / unsupported / unknown; table in `lib/compat.mjs`, currently 4.1 and 4.2 supported). For incompatible desktops: run `zcode-bridge upgrade --check` first, then decide between upgrading the hub or waiting for a protocol package update.

All commands support `--help`; use `help <command>` for details. The stdio server writes only JSON-RPC to stdout and releases connections on EOF. `npm test` runs offline/mock checks; `npm pack` builds a distributable client package. No runtime npm dependencies. Hub deployment sources and its phone UI remain in the source repository, outside the npm client archive.

AGPL-3.0-only; third-party license details are retained in [NOTICE](NOTICE) and vendor manifests.
