# zcode-bridge

A portable CLI and stdio MCP server for existing ZCode desktop conversations. Use the official relay directly, or share one connection through a self-hosted hub. Requires Node.js 22+, desktop Web Remote Control, and Chrome for sign-in.

## Install from npm

```sh
npm install --global zcode-bridge@latest
zcode-bridge login --link '<official desktop remote-control URL>'
zcode-bridge mcp-config --transport direct
```

After npm installation, setup and mcp-config use `npx -y zcode-bridge@latest mcp`. Each MCP launch resolves latest. Keep Node.js and npx on the host PATH. Repeat installation and setup to refresh the global CLI and Skill. Source checkouts launch their own code. Deploy the Hub separately. The MCP server returns an offline icon in `serverInfo.icons` of the `initialize` result (a 64x64 color PNG data URI shipped in the package, scaled proportionally from `assets/zcode-bridge-logo.png`). It is included for the 2025-11-25 and 2026-07-28 protocol versions; handshakes for 2025-06-18 and earlier are unchanged.

### For AI agents

Identify the host version, effective config and overrides. Check local help, official documentation, source and issues for tool deadlines, idle timeouts and reliable async wake. Back up the config and preserve longer budgets. For example, with a paired Hub:

```sh
zcode-bridge setup --client codex --transport hub --dry-run
zcode-bridge setup --client codex --transport hub
zcode-bridge doctor --client codex --transport hub
```

Pair each Hub client separately and reload it. For clients sharing a token, pair each again once. A new task accepted with an explicit device sets that credential’s persistent default. Reads and rework preserve it. Existing tasks follow their original device. Specify the device for duplicate task IDs. Instance selection and device environment overrides take precedence.

Use direct for one relay owner. For custom clients register `zcode-bridge mcp`, configure the host for at least 10860 seconds and declare the effective limit via ZCODE_CLIENT_TIMEOUT_MS. Reload, check view=device_status and tools, then call zcode_task_inspect(view=probe, timeout_ms=1000) and confirm the returned ref with view=probe. Record the observed duration separately from the configured three-hour budget. Diagnose and repair constraints before reporting limitations.

### Install as a plugin (Codex and Claude Code)

The repository ships a plugin manifest and a marketplace, so it can be installed as a plugin and shows up with its icon in the Codex `@` menu and the Claude Code `/plugin` browser. The plugin bundles the MCP server (`npx -y zcode-bridge@latest mcp`, tool timeout 10860 seconds), the same Skill and the icon, so setup is not needed. The icon is the color PNG `assets/zcode-bridge-logo.png` (vector source: `assets/zcode-bridge-icon.svg`).

The Codex `@` menu hides skills that a plugin already bundles, so `setup --client codex` and `mcp-config --client codex --apply` install the same plugin: a persistent marketplace is generated at `~/.codex/zcode-bridge-market` (manifest, icon, bundled Skill), then `codex plugin marketplace add <absolute dir>` and `codex plugin add zcode-bridge@zcode-bridge-local` run. This local copy ships no MCP server; the host's `zcode_bridge` entry provides it. An existing `zcode-bridge-local` marketplace, or the same plugin enabled from another marketplace, is reused instead of registering a second copy. When the enabled plugin ships its own MCP server, `setup` and `mcp-config --apply` leave `config.toml` alone (`ok:false`, `mcp-managed-by-plugin`); with several Bridge plugins enabled they report `plugin-duplicate` and register nothing, and `doctor` reports the duplicate too. After a successful install the old `~/.codex/skills/zcode-bridge` is moved to `~/.codex/skills-backup/` (only after the cached plugin's `composerIcon` is verified to be the repo's color PNG, byte for byte); on any failure it stays untouched, and `doctor --client codex` reports the plugin, its icon and a leftover standalone skill.

```sh
codex plugin marketplace add limdx9706/zcode-bridge
codex plugin add zcode-bridge@zcode-bridge
```

In Claude Code run `/plugin marketplace add limdx9706/zcode-bridge`, then `/plugin install zcode-bridge@zcode-bridge`. Sign in once with `npx zcode-bridge@latest login --link '<remote-control URL>'`. Choose either a marketplace install (bundles the MCP server) or `setup`; installing both gives you two sets of MCP tools. When moving Claude Code from setup to the plugin, remove the setup copy under `~/.claude/skills/zcode-bridge`.

Presentation for Codex (name, descriptions, default prompts, icons) lives in `.codex-plugin/plugin.json`, for Claude Code in `.claude-plugin/plugin.json`, and the shared marketplace in `.claude-plugin/marketplace.json`. MCP configuration is per client: Claude Code reads `.mcp.json` at the root, Codex reads `.codex-mcp.json`.

## Review workflow

The plugin ships its working method in the MCP instructions, the tool descriptions and the installed skill. The lead agent researches the repository, compares approaches and writes a contract with intent, non-goals, requirements and a plan. ZCode implements, tests and summarizes. The lead agent reviews the full diff and the tests against the contract.

1. Use `zcode_task_inspect` with view=list for the five latest tasks (q filters IDs, open_only selects active work) or view=status with task_id. Use devices and sessions to find the target. In view=models, q filters model IDs or names and session_id shows that session’s selection.
2. Call `zcode_task_submit` once per outcome with task_id, session_id, workspace, task, self_test and acceptance. Supply repository when the Git root differs from workspace. The optional model and effort select the model and the thinking level of the run, with values from view=models. The optional goal=true runs it as a native Goal, with the model and thinking level of the session.
3. Submit holds the call until the result and returns evidence.increment, execution history, output excerpts and gaps. Leave timeout_ms unset to wait through completion. Use wait=false for background work and resume with zcode_task_inspect(view=wait, task_id) in one call. Automatic compaction follows evidence capture.
4. Verify changes, assertions and outputs, tracing execution for concrete questions. At handoff check every original outcome against the final implementation. Record the judgment in review via zcode_task_review. Choose accepted to proceed or changes_requested with a concrete fix and rework=true to send the correction and wait.

The default profile is collaboration with strict review. Profiles minimal, readonly and full are selected via `mcp --profile`. See [Bridge Spec](docs/TASK-CONTRACT.md) and the [review protocol](docs/REVIEW-PROTOCOL.md).

### Releasing a version

The version string lives in `package.json`, `package-lock.json`, `bin/zcode-remote.mjs`, `hub/server.mjs`, `mcp/server.mjs`, `test/setup.test.mjs`, `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`. After the change is on main, push a matching tag:

```sh
git tag v0.18.3 <commit> && git push origin refs/tags/v0.18.3
```

GitHub Actions (`.github/workflows/npm-publish.yml`) checks that the tag matches the package version and belongs to main, runs the installation tests, and publishes through npm trusted publishing. Clients pick up the release on their next MCP launch through `npx zcode-bridge@latest`. Deploy the Hub separately with `zcode-bridge upgrade --yes`.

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
