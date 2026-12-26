# zcode-bridge

## 安装 Agent 的首要任务

识别当前宿主、版本、启动方式、实际配置文件和覆盖优先级。结合本机帮助、官方文档、对应版本源码和 Issues，查清工具总超时、空闲超时、进度通知与后台唤醒。目标是一次调用连续等待三小时，期间由程序跟踪任务。

先备份并预览 `zcode-bridge setup --client CLIENT --dry-run`，应用后运行 `zcode-bridge doctor --client CLIENT`。自定义宿主直接注册 `zcode-bridge mcp`，将工具和空闲预算配置到至少 10860 秒，保留更长设置。用服务环境变量 ZCODE_CLIENT_TIMEOUT_MS 传入实际毫秒上限，配置变更时更新 ZCODE_CONFIG_REV。变量只声明能力，宿主上限由宿主自身配置。

重载后通过宿主调用 zcode_task_inspect(view=probe, timeout_ms=1000)，再以 view=probe 和返回的 ref 确认。按需验证 360000 和 10800000 毫秒。分别报告配置值和实测时长。检查 device_status、设备和工具发现。失败时定位覆盖配置、传输中断或版本限制，尝试修复和可靠异步唤醒，列出已验证结果与剩余限制。显式 wait=false 可后台派单。派发与续等各用一次调用挂到任务结束，timeout_ms 留空。

把 ZCode 桌面对话接到 Codex、Claude Code、Cursor 等支持 stdio MCP 的客户端，也提供独立 CLI。支持直接连接官方远控 relay，或连接已有共享 hub；无需运行另一个模型代理。

[English](README.en.md)

## 安装与登录

需要 Node.js 22 或更新版本、已开启 Web 远程控制的 ZCode 桌面端，以及 Chrome。源码在 [GitHub](https://github.com/limdx9706/zcode-bridge)（AGPL-3.0）。

```sh
npm install --global zcode-bridge@latest
zcode-bridge login --link '<从 ZCode 桌面端复制的官方远控链接>'
zcode-bridge status --transport direct
```

通过 npm 安装后，setup 和 mcp-config 生成 `npx -y zcode-bridge@latest mcp` 启动配置。每次启动 MCP 时由 npm 解析 latest，运行中的任务沿用启动版本。宿主需要能找到 Node.js 和 npx。更新全局 CLI 和 Skill 时重新执行安装与 setup。源码版配置直接运行当前检出版本。Hub 单独部署。MCP 服务在 `initialize` 回执的 `serverInfo.icons` 里带离线图标（随包的 64x64 彩色 PNG data URI，由 `assets/zcode-bridge-logo.png` 等比缩小）；2025-11-25 与 2026-07-28 协商带图标，2025-06-18 及更早的协议日期握手不变。

login 会打开专用 Chrome profile 完成官方登录并保存登录态，不读取日常浏览器资料。macOS、Linux、Windows 有 Chrome 默认路径发现；自定义安装用 `--chrome <可执行文件路径>` 或 `ZCODE_CHROME`。远控链接变化时再次执行 `login --link '<新链接>'`。

可直接从源码运行 `node bin/zcode-remote.mjs <命令>`。`--help`、`help <命令>` 和 `<命令> --help` 均可离线使用。

## MCP 配置

确认客户端和传输方式，以下以 Codex 连接已配对的 Hub 为例。安装会备份现有配置，重复执行可检查是否仍需更新。

```sh
zcode-bridge setup --client codex --transport hub --dry-run
zcode-bridge setup --client codex --transport hub
zcode-bridge doctor --client codex --transport hub
```

客户端名支持 `codex`、`claude-code`、`opencode`、`cursor`、`gemini-cli`。纯直连使用 `--transport direct`。Claude Code 和 OpenCode 同步安装独立 Skill；Codex 安装本地插件 `zcode-bridge@zcode-bridge-local`（见下节），MCP 只来自 `config.toml` 这一条。执行等待预算默认 10800 秒，支持超时配置的客户端预留 60 秒收尾。重载后调用 `zcode_task_inspect(view=device_status)` 核对实际连接，使用探针测量宿主等待能力。

## 作为插件安装（Codex / Claude Code）

仓库自带插件清单和 marketplace，可以直接以插件形式安装，在 Codex 的 `@` 菜单和 Claude Code 的 `/plugin` 里带图标出现。插件自带 MCP 服务（`npx -y zcode-bridge@latest mcp`，工具超时 10860 秒）、同一套 Skill 和图标，不需要再执行 setup。图标是彩色 PNG `assets/zcode-bridge-logo.png`（矢量文件 `assets/zcode-bridge-icon.svg`）。

Codex 的 `@` 菜单会自动隐藏插件内已有的技能，所以 `setup --client codex` 和 `mcp-config --client codex --apply` 装的也是同一套插件：在 `~/.codex/zcode-bridge-market` 生成持久的市场目录（清单、图标、内置 Skill），执行 `codex plugin marketplace add <绝对目录>` 与 `codex plugin add zcode-bridge@zcode-bridge-local`。这份本地插件不带 MCP 服务，由宿主的 `zcode_bridge` 条目提供，避免双份。本机已登记 `zcode-bridge-local` 市场或已启用其他市场里的同名插件时直接沿用，不再注册第二份。已启用的同名插件自带 MCP 时，`setup` 与 `mcp-config --apply` 不再写 `config.toml`（回执 `ok:false`、`mcp-managed-by-plugin`，MCP 由插件管理）；同时启用多个 Bridge 插件时报 `plugin-duplicate`，不注册也不写配置，`doctor` 同样报告重复。安装成功后，旧的 `~/.codex/skills/zcode-bridge` 移到 `~/.codex/skills-backup/` 备份（迁移前核对插件缓存的 `composerIcon` 是仓库里的彩色 PNG 且字节一致）；任一步失败则原样保留，`doctor --client codex` 会报告插件、图标与残留的独立技能。

```sh
codex plugin marketplace add limdx9706/zcode-bridge
codex plugin add zcode-bridge@zcode-bridge
```

Claude Code 在会话里执行 `/plugin marketplace add limdx9706/zcode-bridge`，再执行 `/plugin install zcode-bridge@zcode-bridge`。登录仍需执行一次 `npx zcode-bridge@latest login --link '<远控链接>'`。直接从市场安装（自带 MCP）与 `setup` 二选一，两者都装会得到两套 MCP 工具。Claude Code 从 setup 切换到插件时，删除 `~/.claude/skills/zcode-bridge` 里 setup 装的那份。

Codex 的展示信息（名称、简介、默认提示、图标）在 `.codex-plugin/plugin.json`，Claude Code 的在 `.claude-plugin/plugin.json`，两边共用的 marketplace 在 `.claude-plugin/marketplace.json`。MCP 配置按客户端分开：Claude Code 读根目录 `.mcp.json`，Codex 读 `.codex-mcp.json`。

## 研发协作

默认配置 `collaboration` 提供 5 个工具和一套随插件安装的工作方法。主 Agent 调研代码、历史和边界，比较方案，写出含目的、非目标、行为要求和实施计划的任务书。ZCode 按计划开发、自测和总结，主 Agent 对照任务书审查完整差异、测试断言和实际输出，按疑点追查执行记录。换阶段和交付前从原始分工反查各项行为是否落实。

派单的这一条调用挂到任务结束并返回审查材料，`timeout_ms` 留空，调用挂起期间就是等待。后台派单用 `wait=false`。续等用 `zcode_task_inspect(view=wait, task_id=...)`，同样一次挂到结束。等待模式下保存本轮记录后自动请求压缩，测试失败也触发，同会话后续任务在压缩期间排队。单次可传 `auto_compact=false`。全局默认值用 `ZCODE_WAIT_DEFAULT` 和 `ZCODE_AUTO_COMPACT` 设置为 true 或 false。

| 工具 | 用法 |
|---|---|
| `zcode_task_inspect` | 用 status 查单个任务，list 找任务，device_status 查连接。其他视图包括 devices、sessions、models、history、goal、wait、probe、contract、evidence、execution、reconcile、recall 和 metrics |
| `zcode_task_submit` | 传 task_id、session_id、workspace、task、self_test 和 acceptance，见[任务书](docs/TASK-CONTRACT.md)。可选 model 和 effort 取自 view=models。goal=true 使用会话模型与档位，正文渲染后最多 4000 字符 |
| `zcode_resolve_interaction` | 处理 input_required，再续等同一句柄 |
| `zcode_task_review` | 用 review 写明独立审查结论，Bridge 自动绑定本轮执行。changes_requested 加 fix 和 rework=true 直接派发修复并等待 |
| `zcode_stop_session` | 停止指定会话的前台执行 |

选择设备用 device_ref，多窗口时指定完整 device_sid。list 默认返回最近 5 个任务，open_only=true 只看未结项，q 按任务 ID 查找。models 的 q 匹配名称或 ID，传 session_id 可看该会话选中的模型与档位。CLI 示例为 `zcode-bridge models --q flash --limit 3`。

用 history 查会话，status 加 task_id 查任务。投递回执不确定时用回执里的 reconcile 参数（session_id 与 command_id）对账。完成后直接审查回执中的 evidence，再用 execution 和 ref 取具体输出。验收通过才推进依赖阶段。主 Agent 核对 evidence.increment、本轮执行和测试，按[验收协议](docs/REVIEW-PROTOCOL.md)补查。缺陷明确时用 changes_requested 和 rework=true 直接派发修复并等待。

`mcp --profile minimal` 提供四个日常工具，`readonly` 只提供查询，`full` 加入设备、会话、Goal 管理及 Hub 运维。启动参数 `--policy strict|guided|off` 控制验收强度，默认 strict。MCP 原生 Tasks 客户端协商成功后可在同一派发入口请求异步操作。

参阅[规格](docs/TASK-CONTRACT.md)、[审查](docs/REVIEW-PROTOCOL.md)、[输出与恢复](docs/CONTEXT-OPTIMIZATION.md)和[适配](docs/AGENT-COMPATIBILITY.md)。

## 两种传输

| 选择 | 行为 |
| --- | --- |
| `direct` | 本进程用保存的官方登录态和远控链接连接 relay，每次操作后释放；无须自建服务器 |
| `hub` | 经已配对 hub 的 HTTP API 操作桌面端，适合多个客户端或手机共用一座远控桥 |
| `auto`（默认） | 发现既有 hub 配对则沿用；新用户使用 direct。部分配对报配置错误，避免意外抢占远控终端 |

`--transport` 优先于 `ZCODE_TRANSPORT`。调用失败不会自动切换传输或重发消息。direct 按目标（账号+设备+窗口）串行：A 设备的长等待不阻塞 B 设备的读写，元数据/选择/列表操作不占连接队列；同一目标的操作仍串行。不同进程、官方远控网页、常驻 hub 仍共用同一桌面的单终端名额，可能互相替换（`terminal-replaced` 明确返回、不反抢）；不同设备之间并发不受此限制。已有 hub 时建议所有客户端共用 hub。

### direct 的单终端约束与断线口径

中继每台设备只保留一个远控终端：hub 常驻且自动重连，所以 hub 持有同一台设备时，direct 连接约 1 秒内会被顶掉；direct 明确返回 `terminal-replaced`，不反抢。回执带 `connection_lost`（`reason` / `at`）和按事实写的 `hint`：已配对 hub 时提示用 hub 传输等同一 `operation_id`，未配对时说明是另一个远控终端占用了名额。

只剩 direct 一个终端时，等待调用 的断线按以下口径：

- 回合运行中连接断开：等待侧立即察觉，3 秒内回 `status: unknown`、`error: upstream-unreachable`，句柄带 `connection_lost`；句柄保留，稍后用同一 `operation_id` 续等，不重发任务。
- 非顶号断线：同一次 等待调用 内退避重连并继续等待，不重置总预算；`reconnects` 是本次调用的重连次数，窗口 `ZCODE_DIRECT_RECONNECT_MS` 默认 30 秒。窗口耗尽仍无结论时如实回 `unknown` + `connection_lost`，不伪造终态；顶号不重连。
- 订阅健康但 60 秒零帧（`ZCODE_WAIT_SILENT_PROBE_MS`）：做一次保活读取与分类，确认连接与订阅仍在；有帧时读取为 0。hub 面 feed 没有 `loss()` / `silentFor()`，等待行为不变、保活读取为 0。
- 连接阶段 `device-offline` 每 0.5 秒重试、累计 5 秒，其它连接类失败累计 10 秒；顶号、认证/归属/参数类不重试。`send` 之前断线用同一 `command_id` 重做（最多 2 次、累计 15 秒），桌面只收到一条输入；`send` 之后仍回 `send-unconfirmed` + `command_id`，不自动重发、不对账。
- 连接层裸码（`socket-closed`、`heartbeat-timeout` 等）归一为 `upstream-unreachable`，原始码放 `reason`，所有回执都有 `hint`。

### 服务器授权码配对（推荐）

服务器管理员通过 SSH 在 Hub 服务器运行：

```sh
docker exec zcode-bridge-hub node hub/pair-code.mjs
```

命令从容器环境读取管理凭据，显示一次性授权码：**10 分钟内有效，只能使用一次**。把它交给需要接入的电脑；不需要把管理令牌复制到该电脑。Windows PowerShell 或 Mac 终端运行：

```sh
zcode-bridge pair --hub 'https://your-hub.example' --code
```

按提示粘贴授权码并回车。它是临时凭据，请只通过可信渠道交付；授权码配对只接受 HTTPS（本机测试允许回环 HTTP）。完成后运行 `zcode-bridge status --transport hub`，再运行 `zcode-bridge mcp-config --client codex --transport hub --apply`。源码使用者可将 `zcode-bridge` 替换为 `node bin/zcode-remote.mjs`。Hub 重启后未使用的授权码失效，可重新生成。

每台 Codex 单独配对，使用独立凭证。已有共享凭证的电脑分别重新配对一次并重启客户端。首次派发新任务时用 device 指定目标，Hub 受理后持久记住该凭证的默认设备。下次省略 device 即沿用，显式指定另一台设备派发成功即可切换。查询、失败、返工保留偏好。续等和验收按原任务定位，跨设备重名时指定 device。实例选择和 ZCODE_DEVICE、ZCODE_HUB_DEVICE 启动配置优先于凭证偏好。已有不同 Hub 配置时命令会拒绝覆盖，可通过单独的 `ZCODE_REMOTE_HOME` 使用另一套配置。

### 升级 hub

桌面端升级（如 4.1.x → 4.2.x）协议兼容时 hub 无需改动——hub 会在桌面端回来后自动重连（`/v1/status` 的 `upstream.lastLostAt/lastError/reconnectAttempts/nextRetryAt` 可观察全过程）。协议升级不兼容时按下面流程升级 hub：

```sh
node bin/zcode-remote.mjs upgrade --check          # 只读：报告本地仓库 / hub / 桌面端版本 + 兼容性 + 是否有可部署更新
node bin/zcode-remote.mjs upgrade --dry-run        # 只读预览：rsync -azn 列出将变更的文件（同版本/降级差异也能预览，不部署）
node bin/zcode-remote.mjs upgrade --yes            # 部署：目标校验 → SSH 身份绑定 → rsync 同步 → deploy/deploy.sh → 健康检查 → release-cleanup
```

同步范围与 [docs/LOCAL-OPERATIONS.md](docs/LOCAL-OPERATIONS.md) 的手工命令一致（`lib vendor hub deploy bin mcp web .dockerignore README.md`，排除 `hub/.env`、`hub/*.token`、`hub/codex-token`、`hub/phone-token`、`data/`）；`--ssh`/`--remote-dir` 可改目标（默认 `tencent`、`/opt/zcode-bridge`）。full 配置下的 MCP 入口为 `zcode_hub_update(action: check)` 只读随时可调（`dry_run: true` 附带将变更清单）；`action: deploy` 需环境变量 `ZCODE_ALLOW_HUB_DEPLOY=1`（用户明确授权后才设置）。

部署安全（0.8.4）：任何 rsync（含预览）之前做一次只读 **SSH 身份绑定（preflight）**——远端读取部署目录里的管理令牌（`hub/admin.token` 或 `hub/.env` 的 `ZCODE_HUB_ADMIN_TOKEN`）、只回传 SHA-256 指纹，与本地已配对 hub 的管理令牌指纹比较；不匹配、远端文件缺失、SSH 失败或参数形如选项注入 → `upgrade-incorrect-hub`，零 rsync、零部署（令牌明文既不进 argv 也不进日志）。部署后自动执行服务器的 `release-cleanup.sh`（存在才执行；清理环节的任何异常都只标注 `cleanup`，不改变「已成功部署」的结论）。

## 配置与排障

凭据默认在 `~/.ydt/zcode-remote/`，`ZCODE_REMOTE_HOME` 可覆盖；目录 0700、文件 0600。`auth.json` 是官方登录态，`config.json` 保存远控链接，`hub.json` 和 `codex-token` 是 hub 配对。工具结果不返回认证 token。

- 登录缺失/失效：`login --link '<远控链接>'`；hub 用户加 `--push`。
- 设备离线/连接超时：确认桌面 Web 远控已开启、链接有效。
- 终端被替换：关闭重复的 direct/官方网页连接，或统一经 hub。
- `sess_…` 是桌面对话 ID，可直接读取；独立 `zcode-executor` 的 `x_…` 是它自己的本地任务登记 ID。
- 协议兼容性按桌面版本自动检测：`zcode_task_inspect` 的 status 与 devices 回执带 `compatibility`（supported / unverified / unsupported / unknown；表见 `lib/compat.mjs`，当前 4.1 与 4.2 为 supported）。非兼容时的处理流程：先 `node bin/zcode-remote.mjs upgrade --check` 看本地是否有可部署更新，再决定升级 hub 还是等协议包更新。跨平台 Chrome 路径分支经离线检查，真实桌面登录与对话验收在 Intel Mac / macOS 15 完成。

## 版本发布

版本号同时写在 `package.json`、`package-lock.json`、`bin/zcode-remote.mjs`、`hub/server.mjs`、`mcp/server.mjs`、`test/setup.test.mjs`、`.codex-plugin/plugin.json`、`.claude-plugin/plugin.json` 和 `.claude-plugin/marketplace.json`。改动推送到 main 后，推送同版本标签即可发布：

```sh
git tag v0.18.3 <提交> && git push origin refs/tags/v0.18.3
```

GitHub Actions（`.github/workflows/npm-publish.yml`）会校验标签与版本号一致、该提交属于 main、运行安装测试，再通过 npm 可信发布自动上传。客户端下次启动 MCP 时由 `npx zcode-bridge@latest` 获取新版。Hub 用 `zcode-bridge upgrade --yes` 单独部署。

## 开发与许可证

```sh
npm test
npm pack --dry-run
```

零运行时 npm 依赖。离线/模拟检查不调用真实模型；真实 ake 对话验收范围与结果见源码仓库的 `docs/VALIDATION.md`，使用改进见 `docs/USABILITY.md`。

AGPL-3.0-only。vendored 协议的来源与各自许可证见 [NOTICE](NOTICE) 和 vendor 内的清单。
