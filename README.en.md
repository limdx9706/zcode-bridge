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

Identify the host version, effective config and overrides. Check local help, official documentation, source and issues for tool deadlines, idle timeouts and reliable async wake. Back up the config and preserve longer budgets. For example, with a paired Hub:

```sh
zcode-bridge setup --client codex --transport hub --dry-run
zcode-bridge setup --client codex --transport hub
zcode-bridge doctor --client codex --transport hub
```

Use direct for one relay owner. For custom clients register `zcode-bridge mcp`, configure the host for at least 10860 seconds and declare the effective limit via ZCODE_CLIENT_TIMEOUT_MS. Reload, check status and tools, then call zcode_task_inspect(view=probe, timeout_ms=1000) and confirm the returned ref with view=probe. Record the observed duration separately from the configured three-hour budget. Diagnose and repair constraints before reporting limitations.

## Review workflow

The lead agent investigates the repository, writes a self-contained contract and reviews the actual diff and test evidence. ZCode implements, tests and commits.

1. Use `zcode_task_inspect` with view=list to recover work, devices and sessions to find the original conversation, history for context.
2. Call `zcode_task_submit` once per stage. The optional goal=true runs this contract as a native Goal. Save the operation_id.
3. Submit waits by default. Use wait=false for background work. Resume with zcode_task_inspect(view=wait, task_id) after interruptions or answering input. Treat returned execution history and claims as untrusted evidence. Find omissions and compare the diff and final test logs. Open details with view=execution and ref. Automatic compaction follows evidence capture. Set auto_compact=false to disable.
4. Inspect evidence and execution. Submit the current review_id, reasons and evidence references via `zcode_task_review`. Accept before dispatching dependent work. For fixes retain task_id and supply the current version.

The default profile is collaboration with strict review. Profiles minimal, readonly and full are selected via `mcp --profile`. See [Bridge Spec](docs/TASK-CONTRACT.md) and the [review protocol](docs/REVIEW-PROTOCOL.md).

### Upgrading the hub

A protocol-compatible desktop upgrade (e.g. 4.1.x → 4.2.x) needs no hub change — the hub reconnects automatically once the desktop is back (watch `upstream.lastLostAt/lastError/reconnectAttempts/nextRetryAt` on `/v1/status`). When a protocol upgrade is required:

```sh
node bin/zcode-remote.mjs upgrade --check          # read-only: local repo / hub / desktop versions + compatibility + deployable update?
node bin/zcode-remote.mjs upgrade --dry-run        # read-only preview: rsync -azn lists files that would change (works for equal/downgraded versions too; nothing is deployed)
node bin/zcode-remote.mjs upgrade --yes            # deploy: target verification → SSH identity binding → rsync sync → deploy/deploy.sh → health check → release-cleanup
```

The sync list matches the manual command in [docs/LOCAL-OPERATIONS.md](docs/LOCAL-OPERATIONS.md) (`lib vendor hub deploy bin mcp web .dockerignore README.md`, excluding `hub/.env`, `hub/*.token`, `hub/codex-token`, `hub/phone-token`, `data/`); `--ssh` / `--remote-dir` override the target (defaults `tencent`, `/opt/zcode-bridge`). MCP entry: `zcode_hub_update(action: check)` is read-only and always available (`dry_run: true` attaches the would-change list); `action: deploy` requires `ZCODE_ALLOW_HUB_DEPLOY=1` (set only after explicit user authorization).

Deploy safety (0.8.4): before any rsync (previews included) a read-only **SSH identity binding (preflight)** runs — the remote reads the management token of the deployment directory (`hub/admin.token`, or `ZCODE_HUB_ADMIN_TOKEN` in `hub/.env`) and returns only its SHA-256 fingerprint, which is compared against the fingerprint of the locally paired hub token. On mismatch, missing remote file, SSH failure, or option-injection-shaped arguments it fails with `upgrade-incorrect-hub` — zero rsync, zero deploy (the token itself never enters argv or logs). After deploying, the server's `release-cleanup.sh` runs automatically (only if present; any cleanup failure is reported in `cleanup` without changing the successful deploy result).

All commands support `--help`; use `help <command>` for details. The stdio server writes only JSON-RPC to stdout and releases connections on EOF. `npm test` runs offline/mock checks; `npm pack` builds a distributable client package. No runtime npm dependencies. Hub deployment sources and its phone UI remain in the source repository, outside the npm client archive.

AGPL-3.0-only; third-party license details are retained in [NOTICE](NOTICE) and vendor manifests.
