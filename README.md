# zcode-bridge

把 ZCode 桌面对话接到 Codex、Claude Code、Cursor 等支持 stdio MCP 的客户端，也提供独立 CLI。支持直接连接官方远控 relay，或连接已有共享 hub；无需运行另一个模型代理。

[English](README.en.md)

## 安装与登录

需要 Node.js 22 或更新版本、已开启 Web 远程控制的 ZCode 桌面端，以及 Chrome。源码在 [GitHub](https://github.com/limdx9706/zcode-bridge)（AGPL-3.0），没有运行时 npm 依赖：克隆后可直接运行 `node bin/zcode-remote.mjs`，也可打包安装：

```sh
git clone https://github.com/limdx9706/zcode-bridge.git
cd zcode-bridge
npm pack && npm install --global ./zcode-bridge-*.tgz
zcode-bridge login --link '<从 ZCode 桌面端复制的官方远控链接>'
zcode-bridge status --transport direct
```

login 会打开专用 Chrome profile 完成官方登录并保存登录态，不读取日常浏览器资料。macOS、Linux、Windows 有 Chrome 默认路径发现；自定义安装用 `--chrome <可执行文件路径>` 或 `ZCODE_CHROME`。远控链接变化时再次执行 `login --link '<新链接>'`。

可直接从源码运行 `node bin/zcode-remote.mjs <命令>`。旧命令名 `zcode-remote` 保留。`--help`、`help <命令>` 和 `<命令> --help` 均可离线使用。

## MCP 配置

**写给 AI agent（For AI agents）**：一条命令把本服务器直接接入当前机器的 MCP 客户端。幂等可重跑（无变化不写、不产生新备份），输出改了哪个文件、哪些键、备份路径：

```sh
zcode-bridge mcp-config --client codex --apply        # Codex CLI（~/.codex/config.toml；TOML 文本级编辑，保留注释）
zcode-bridge mcp-config --client codex --device <ID> --apply  # --device 写进启动 args、ZCODE_REMOTE_HOME 写进 env（预览/apply 一致、幂等）
zcode-bridge mcp-config --client claude-code --apply  # Claude Code（~/.claude.json；超时字段 timeout，毫秒）
zcode-bridge mcp-config --client cursor --apply       # Cursor（~/.cursor/mcp.json）
zcode-bridge mcp-config --client gemini-cli --apply   # Gemini CLI（~/.gemini/settings.json）
```

不带 `--apply` 只预览目标文件与将要写入的条目。写入内容只有 command/args/工具超时（超时与等待上限同源，默认 3 小时；`timeout_ms` 上限也由 `ZCODE_WAIT_MAX_MS` 控制），不含认证 token；已有 `zcode_bridge` 段只更新这几个字段，用户的其他配置与注释全部保留，写前自动备份 `<file>.bak-<时间戳>`。

`codex` / `claude-code` 的 `--apply` 会同时安装 `zcode-bridge` skill 到 `~/.codex/skills/`（Claude Code 为 `~/.claude/skills/`），内容来自仓库 `skills/zcode-bridge/SKILL.md`，幂等。MCP 的 `initialize` 响应也带 `instructions`（send→wait 工作流、不轮询、不重发）——Codex 会把它注入该 namespace 每个工具的描述，其他客户端按协议读取。两层合起来解决「agent 装了 MCP 但想不到用 `zcode_wait`」：skill 管「什么时候该用」，instructions 和工具描述管「怎么调」。

### 备选：手工复制配置

输出当前安装位置的配置，复制到 MCP 客户端：

```sh
zcode-bridge mcp-config --transport direct
# Codex 使用 TOML：
zcode-bridge mcp-config --transport direct --format toml
```

通用 JSON 示例：

```json
{
  "mcpServers": {
    "zcode_bridge": {
      "command": "zcode-bridge",
      "args": ["mcp", "--transport", "direct"]
    }
  }
}
```

客户端 PATH 不含全局 npm 目录时，使用 `mcp-config` 生成的绝对 Node 和脚本路径。原 `node mcp/server.mjs` 入口继续可用，也接受 `--transport`。服务器 stdout 只输出 MCP JSON-RPC。

## 两种传输

| 选择 | 行为 |
| --- | --- |
| `direct` | 本进程用保存的官方登录态和远控链接连接 relay，每次操作后释放；无须自建服务器 |
| `hub` | 经已配对 hub 的 HTTP API 操作桌面端，适合多个客户端或手机共用一座远控桥 |
| `auto`（默认） | 发现既有 hub 配对则沿用；新用户使用 direct。部分配对报配置错误，避免意外抢占远控终端 |

`--transport` 优先于 `ZCODE_TRANSPORT`。调用失败不会自动切换传输或重发消息。direct 按目标（账号+设备+窗口）串行：A 设备的长等待不阻塞 B 设备的读写，元数据/选择/列表操作不占连接队列；同一目标的操作仍串行。不同进程、官方远控网页、常驻 hub 仍共用同一桌面的单终端名额，可能互相替换（`terminal-replaced` 明确返回、不反抢）；不同设备之间并发不受此限制。已有 hub 时建议所有客户端共用 hub。

### direct 的单终端约束与断线口径

中继每台设备只保留一个远控终端：hub 常驻且自动重连，所以 hub 持有同一台设备时，direct 连接约 1 秒内会被顶掉；direct 明确返回 `terminal-replaced`，不反抢。回执带 `connection_lost`（`reason` / `at`）和按事实写的 `hint`：已配对 hub 时提示用 hub 传输等同一 `operation_id`，未配对时说明是另一个远控终端占用了名额。

只剩 direct 一个终端时，`zcode_wait` 的断线按以下口径：

- 回合运行中连接断开：等待侧立即察觉，3 秒内回 `status: unknown`、`error: upstream-unreachable`，句柄带 `connection_lost`；句柄保留，稍后用同一 `operation_id` 续等，不重发任务。
- 非顶号断线：同一次 `zcode_wait` 内退避重连并继续等待，不重置总预算；`reconnects` 是本次调用的重连次数，窗口 `ZCODE_DIRECT_RECONNECT_MS` 默认 30 秒。窗口耗尽仍无结论时如实回 `unknown` + `connection_lost`，不伪造终态；顶号不重连。
- 订阅健康但 60 秒零帧（`ZCODE_WAIT_SILENT_PROBE_MS`）：做一次保活读取与分类，确认连接与订阅仍在；有帧时读取为 0。hub 面 feed 没有 `loss()` / `silentFor()`，等待行为不变、保活读取为 0。
- 连接阶段 `device-offline` 每 0.5 秒重试、累计 5 秒，其它连接类失败累计 10 秒；顶号、认证/归属/参数类不重试。`send` 之前断线用同一 `command_id` 重做（最多 2 次、累计 15 秒），桌面只收到一条输入；`send` 之后仍回 `send-unconfirmed` + `command_id`，不自动重发、不对账。
- 连接层裸码（`socket-closed`、`heartbeat-timeout` 等）归一为 `upstream-unreachable`，原始码放 `reason`，所有回执都有 `hint`。

### 服务器授权码配对（推荐）

先把支持此功能的新版本部署到 Hub；旧 Hub 不支持授权码接口。服务器管理员通过 SSH 在 Hub 服务器运行：

```sh
docker exec zcode-bridge-hub node hub/pair-code.mjs
```

命令从容器环境读取管理凭据，显示一次性授权码：**10 分钟内有效，只能使用一次**。把它交给需要接入的电脑；不需要把管理令牌复制到该电脑。Windows PowerShell 或 Mac 终端运行：

```sh
zcode-bridge pair --hub 'https://your-hub.example' --code
```

按提示粘贴授权码并回车。它是临时凭据，请只通过可信渠道交付；授权码配对只接受 HTTPS（本机测试允许回环 HTTP）。完成后运行 `zcode-bridge status --transport hub`，再运行 `zcode-bridge mcp-config --client codex --transport hub --apply`。源码使用者可将 `zcode-bridge` 替换为 `node bin/zcode-remote.mjs`。Hub 重启后未使用的授权码失效，可重新生成。

配对得到现有的共享工具令牌；撤销该令牌会影响使用同一令牌的所有客户端，当前不支持单独撤销某台设备。已有不同 Hub 配置时命令会拒绝覆盖，可通过单独的 `ZCODE_REMOTE_HOME` 使用另一套配置。

### 兼容旧版：管理 token 配对

仍可从 stdin 输入管理 token：

```sh
zcode-bridge pair --hub 'https://your-hub.example' < /path/to/admin-token
zcode-bridge login --push
zcode-bridge mcp --transport hub
```

也可在 MCP 客户端环境中配置 `ZCODE_HUB_URL` 和 `ZCODE_HUB_TOKEN`（工具 token）。已有 `hub.json` / `codex-token` 配对文件原样可用。新建对话与模型目录需要 hub 0.3.0；交互回答/设备选择/停止/归档置顶这五个新工具，以及既有工具的 `device`、`include_state` 参数，需要 hub 0.4.0；设备命名（`zcode_rename_device`）、实例级选择（`zcode_select_device`）与 `device_ref` 标识需要 hub 0.9.0（能力位 `deviceRename` / `deviceRoutingV2`）（旧 hub 会明确报 `hub-upgrade-required`，不会回退 direct，也不会把带 `device` 的调用悄悄落到默认设备）。原四工具兼容更旧 hub。hub 部署源码、手机页和本机运维记录保留在源码仓库，npm 客户端包不含部署数据或手机页。

## 工具与命令

| MCP 工具 | CLI | 用途 |
| --- | --- | --- |
| `zcode_status` | `status` | 登录和所选连接状态 |
| `zcode_list_sessions` | `list --q 关键词 --workspace 路径` | 全工作区会话列表、标题筛选 |
| `zcode_read_session` | `history --session sess_ID` | 按完整 ID 解析工作区、唤醒并读取 |
| `zcode_send_message` | `send --session sess_ID --text 内容` | 追加消息；省略 mode 跟随会话设置（auto），可显式 send / queue / guide |
| `zcode_list_models` | `models` | 当前可用模型的准确 provider/model ID 和思考等级 |
| `zcode_create_session` | `create --workspace 路径 --model provider/model --text 首条消息` | 创建持久对话并立即启动首条回复；workspace 必须是设备上已存在的目录，否则会话里的命令行与 MCP 都起不来（Windows 报 spawn …bash.exe ENOENT，易误判成 Git 路径问题） |
| `zcode_resolve_interaction` | `resolve --session sess_ID --interaction 交互ID (--option ID [--option …] \| --text 回答 \| --action accept\|decline\|cancel)` | 回答待处理的提问/审批（pendingInteractions）；答案须在可选项内 |
| `zcode_list_devices` | `devices` | 全部可访问设备（device_ref / display_name / alias / online_state / is_default / is_selected / connections） |
| `zcode_rename_device` | `rename-device --device ID --name 名称 [--if-revision N]` | 设备别名（展示用；`--name ''` 清除；hub/direct 各自作用域；不参与路由） |
| `zcode_select_device` | （CLI 用逐次 `--device`） | 切换本 MCP 实例的默认设备（scope=mcp-instance；不改全局默认） |
| `zcode_stop_session` | `stop --session sess_ID` | 停止正在跑的一轮前台执行（与手机页 Stop 同门控） |
| `zcode_archive_sessions` | `archive --session sess_ID [--session …] [--unarchive]` | 批量归档/取消归档（需 hub） |
| `zcode_pin_session` | `pin --session sess_ID [--unpin]` | 置顶/取消置顶（需 hub） |
| `zcode_wait` | `wait --operation op_句柄 [--timeout-ms 250..10800000]` | 等待一次已投递执行结束（只读；预算耗尽可同句柄续等） |
| `zcode_goal_get` | （MCP 工具） | 读取会话 Goal 的快照投影；注明来源，不把 `verified` 当底层记录完成 |
| `zcode_goal_set` | （MCP 工具） | 官方结构化命令设置 Goal，默认不覆盖已有目标 |
| `zcode_goal_pause` / `zcode_goal_resume` | （MCP 工具） | 暂停/恢复 Goal，按官方 CAS 与当前 targetId 绑定；不等于停止会话 |
| `zcode_goal_clear` | （MCP 工具） | 清空 Goal（原生 CAS；缺原生能力回 `goal-native-unsupported`，不停止会话） |

`zcode_read_session` 加 `include_state`（CLI `history --state`）可同时取待回答交互与 `canStop`；发送撞上待回答交互时返回 `awaiting-input` 与 `pending` 列表。

### 多设备（R20，0.9.0）

- `zcode_list_devices` 列出当前可访问的全部设备：`device_ref`（稳定标识）、`device_mid`、`device_sid`、`display_name`、`alias`、`online_state`（online/offline/unknown——unknown 是发现失败，不代表离线）、`is_default`（transport 原默认）与 `is_selected`（本实例选择的设备）。同一台电脑开多个窗口时 `connections` 列出全部在线窗口，会话操作需显式 `device_sid`（多个窗口时返回 `device-window-ambiguous` 并附候选）。
- 选择优先级固定：本次调用 `device` 参数 → `zcode_select_device`（只改本 MCP 实例的默认，不影响其他客户端/手机/持久配置）→ 启动配置（`ZCODE_DEVICE`，其次旧 `ZCODE_HUB_DEVICE`）→ transport 默认目标。无效/离线/歧义目标明确报错（`device-not-found` / `device-ambiguous` / `device-offline`），绝不回落其他设备。
- `zcode_rename_device` 给设备起别名（`--name ''` 清除；1–64 字符，允许中文/emoji；控制字符拒绝）。alias 只影响展示，**不是路由键**——选择/发送仍用 `device_ref` / 完整 `device_mid` / 完整 `device_sid`，名称与短码不作查找。作用域：hub 传输改 hub 共享别名（`scope=hub`），direct 改本机文件（`scope=local`），互不同步。`if_revision` 乐观锁，冲突返回 `metadata-conflict` 带当前值。手机页设备列表底部「管理设备名称」入口改同一份别名。
- `zcode_wait` 绑定句柄的发起设备：不带 `device` 完全按句柄目标等待（忽略实例选择/环境默认/后来变化的默认链接）；带 `device` 只做核对（不一致报 `operation-device-mismatch`）。A 发任务→切到 B→wait 仍等 A。
- **direct 也是多设备**：账号级发现（不要求本机链接、不建 WS）；无保存链接时账号恰有一台在线设备自动选它，多台要求先选择（`device-selection-required`）。远端设备在账号列表核实后合成官方链接连接；保存链接的本机校验只用于 login/saveLink。
- 所有会话类回执附实际解析的 `device` 对象（含 `device_ref` / `display_name`）；跨设备同名会话/同工作区字符串完全隔离，Windows 工作区路径按远端不透明字符串透传。

代答只处理 userInput（如 AskUserQuestion：agent 主动问你的问题）。会话以完全访问（yolo）运行，工具调用不审批、不弹窗，permission 类不暴露给调用方。答案必须在该交互的可选项内，否则返回 `invalid-option` 并附上可选项：表单题用选项 `value`，多选题或多题表单一次给多个选项（MCP `options`，CLI 重复 `--option`；多题间值重复时写 `题号:选项`，题号见 `pending[].questions[].index`），单题表单的 `text` 作为自定义回答。

```sh
zcode-bridge models --transport direct
zcode-bridge create --transport direct --workspace '/path/to/project' \
  --model 'provider/model' --text '你好'
zcode-bridge history --session sess_ID --limit 20
zcode-bridge send --session sess_ID --text '继续这段对话' --wait 60
zcode-bridge send --session sess_ID --text - < /path/to/message.txt
zcode-bridge devices
zcode-bridge history --session sess_ID --state
zcode-bridge resolve --session sess_ID --interaction it_xxx --option continue
zcode-bridge stop --session sess_ID
zcode-bridge pin --session sess_ID
zcode-bridge archive --session sess_ID --session sess_OTHER
```

`--full` 返回原始消息字段，普通摘要包含正文、工具名与状态及思考字数；limit 为 1–200，实际消息窗口受上游接口限制（当前原生读取最多 100 条）。`totalMessages` 指本次上游返回的可见消息数，不代表整个历史库总数。只读历史不触发模型回复；发送和创建会话会使用所选模型的额度。

省略 `--mode`（或 `auto`）时跟随会话自己的「交互行为」设置：空闲立即发送；运行中，会话设为「引导」则插话、设为「队列」则排队（hub 传输下由 hub 排队）。回执的 `mode` 是实际投递方式，`routing` 是会话自己的路由。显式 `send` 需空闲，`queue` 排队，`guide` 是运行中插话。`--wait 0..300` 等待后续稳定回复，超时不取消已投递内容；以原生 ack 和随后读回的历史判断结果。普通单轮回复不代表开发 Goal 完成。

### 长任务等待（send → wait → 同句柄续等）

每次 `send` 受理后都会返回稳定句柄 `operation_id`（`wait_seconds=0` 也有）。需要等任务跑完时：

1. `zcode_send_message`（建议 `wait_seconds: 0`）→ 保存回执里的 `operation_id`；
2. `zcode_wait`（CLI `wait --operation op_…`，默认预算 45s；timeout_ms 上限默认 10800000=3 小时，`ZCODE_WAIT_MAX_MS` 可调——长任务单次等待挂满全程，不必按 120s 切片轮询）→ 返回 `status`：`completed`（带本次最终回复，超长截断并声明，完整正文用 `zcode_read_session`）、`input_required`（带 `pending`，用 `zcode_resolve_interaction` 作答后续等同一句柄）、`working`；
3. `status: working` 且 `wait_timed_out: true` 只是等待预算耗尽、执行仍在跑——用**同一句柄**继续 `zcode_wait`，不要重新发送任务、不要反复读会话或轮询业务文件。句柄的追踪上限按「最后一次有人等待」起算（默认与等待上限同源 3 小时，`ZCODE_WAIT_MAX_MS` 可调）：只要持续用同一句柄续等就一直追踪，长任务跨任意多次续等；无人续等满上限的句柄转 `unknown`（`unknown_reason: stale`），续等无效、按回执提示处理。

**预算有保证**：整次等待最多为预算 + 宽限（预算的 1/10，夹在 3–20 秒之间）——Hub 未应答时也按时返回 `working + wait_timed_out` 或 `unknown + upstream-unreachable`，不会无限挂起。回合失败（包括上游模型通道 503 这类空正文的收尾）返回 `failed` 并附 `last_error`。

**completed 的含义（R18）**：本次输入触发的回合已结束，**且**会话里没有本次任务留下的在途工作（后台 shell / 子智能体 / 进行中的 Goal）。后台通知触发的自动续接回合（无输入行）会被跨过继续等；`turns` 字段给出经历的回合数，`background` 列出期间出现过的后台工作。两类提前返回（都不是终态，都不重发任务）：

- `status: working` + `checkpoint: background-running`——后台任务仍在运行（如 `npm run dev &` 这种不退出的进程，等后台上限默认 45 分钟，`ZCODE_WAIT_BACKGROUND_MAX_MS` 可调）；用同一句柄续等可再挂满一个周期。
- `status: stalled` + `stall_reason: background-result-unconsumed`——后台已结束但 ZCode 未被唤醒来处理结果（默认 5 分钟，`ZCODE_WAIT_BACKGROUND_CONSUME_MS` 可调）；发一条简短消息提醒会话继续，然后用同一句柄续等。

**运行时退出的中断回执（R31）**：等后台期间本次操作仍有在途工作、运行时退出 → `status: cancelled` + `last_error.code=runtime-interrupted`（附 `exitCode/cause/exitedAt`），`last_error.works` 列出被中断的工作（`workId/kind/title/startedAt`），`result` 是中断前最后一条助手输出。退出后的读取超时或失败时 `result_partial: true` 表示输出可能不完整；`settle_path` 说明结论依据：`history`（退出后的读取成功）、`projection`（退出前订阅投影）、`exit-event`（仅凭退出事件与已有输出）。有界读取证明续接回合已完成且工作都被消费时仍结算 `completed`。

`mode=queue` 的句柄：手机 WS2、手机 REST 兼容入口、codex 与 direct 共用 hub 的 deferred 派发器（回执 `delivery: deferred`、`queue_item`、顶层 `queue_position`——登记即有值，按同会话未派发项的登记先后；取消、重新发送与派发归位后剩余项位置即时重排，重新发送回执同样附 `queue_position`），会话空闲后按登记先后发出，沿用原 command/input ID；`waiting_on: deferred` 表示仍在队列；发送时判定会话空闲则不排队，直接按 `startNow` 立即发出（回执 `delivery: startNow`，无 `queue_position`，direct 回执文案注明已立即发送）。手机页输入框右上方「Hub 队列」浮层列出未派发项（位置/状态/附件数/正文预览），可取消尚未派发的项、重新发送或忽略派发永久失败的项（忽略把条目从浮层移除，句柄保持 failed 事实）；浮层只在打开、或关闭后已知仍有排队/失败项时每 2 秒轮询一次，关闭且队列为空时零请求，取消/重新发送完成后立即刷新、剩余项位置标签即时重排（页面加载到首次打开浮层之间不取数，打开浮层即刷新）。REST 兼容入口为 `GET /v1/hub-queue`、`POST /v1/hub-queue/cancel` 与 `POST /v1/hub-queue/resend`，按目标与登记角色隔离（admin 令牌可跨角色），手机只处理自己登记的项，已派发项不可取消，非失败项不可重新发送。取消后同句柄 `zcode_wait` 返回 `status: cancelled`。direct 传输只有排队与对应句柄走已配对且同设备的 hub，其余操作仍直连；没有可用 hub 时显式排队返回 `hub-required-for-queue`，设备不匹配返回 `hub-device-mismatch`，不回退桌面队列。guide 是回合内插话，保持原生语义；会话自己的交互行为为「队列」时 `auto` 由 hub 判定为排队。桌面原生队列仍可能在 ZCode 侧自行持有输入：`status: stalled` + `stall_reason: queue-held`（桌面队列已暂停）或 `queue-stuck` 如实表示输入尚未发出；`cause: session-goal` 表示原因是该会话的 Goal 记录未结束，快照 `goal` 仅供参考。发送失败回执：`upstream-reconnecting`（未送达，可重试）、`send-unconfirmed`（带 `command_id`，先用 zcode_read_session 核对再重发）、`desktop-queue-pending`（桌面队列里还有未发出的输入）。

`mode=guide` 的句柄语义：guide 是对当前回合插话（steer），其句柄等待的是「插话点之后到下一条输入之前」的回合尾部，不是插话单独的答复——需要独立答复用 send/queue。回合进行中的插话（界面直接发消息或 guide）不构成回合边界：原任务的句柄继续等到回合真正结束，结果取该回合最后一条输出。每个句柄的结果是它所属运行的最后一条输出（运行 = 本次输入发起的回合 + 回合内的插话 + 它留下的后台工作触发的续接回合），与别的任务的输出交错时各取各的。完成/取消/失败分别以 `status: completed / cancelled / failed`（失败附 `last_error`）返回，不再把用户中断误报为完成；桌面失联（连续读取失败）返回 `status: unknown + error: upstream-unreachable`，恢复后同句柄续等。

只读等待：不创建模型回合、不切换协作模式、不停止执行（停止用 `zcode_stop_session`）。任务只投递一次；重复等待同一句柄返回缓存结果，不会重新执行；调用方断开（MCP EOF / HTTP abort）即取消本次等待，执行不受影响。

已知限制：`zcode_read_session` 单次最多返回桌面历史窗口（实测约 77–80 条），更早的内容需要后续用 rowsRange 分页读取（本期不做）。等待引擎不依赖更大窗口：输入行滚出窗口后按其时间锚点（`input_created`）继续切片追踪，不产生误报。

### 升级 hub

桌面端升级（如 4.1.x → 4.2.x）协议兼容时 hub 无需改动——hub 会在桌面端回来后自动重连（`/v1/status` 的 `upstream.lastLostAt/lastError/reconnectAttempts/nextRetryAt` 可观察全过程）。协议升级不兼容时按下面流程升级 hub：

```sh
zcode-bridge upgrade --check          # 只读：报告本地仓库 / hub / 桌面端版本 + 兼容性 + 是否有可部署更新
zcode-bridge upgrade --dry-run        # 只读预览：rsync -azn 列出将变更的文件（同版本/降级差异也能预览，不部署）
zcode-bridge upgrade --yes            # 部署：目标校验 → SSH 身份绑定 → rsync 同步 → deploy/deploy.sh → 健康检查 → release-cleanup
```

同步范围与 [docs/LOCAL-OPERATIONS.md](docs/LOCAL-OPERATIONS.md) 的手工命令一致（`lib vendor hub deploy bin mcp web .dockerignore README.md`，排除 `hub/.env`、`hub/*.token`、`hub/codex-token`、`hub/phone-token`、`data/`）；`--ssh`/`--remote-dir` 可改目标（默认 `tencent`、`/opt/zcode-bridge`）。MCP 入口：`zcode_hub_update(action: check)` 只读随时可调（`dry_run: true` 附带将变更清单）；`action: deploy` 需环境变量 `ZCODE_ALLOW_HUB_DEPLOY=1`（用户明确授权后才设置）。

部署安全（0.8.4）：任何 rsync（含预览）之前做一次只读 **SSH 身份绑定（preflight）**——远端读取部署目录里的管理令牌（`hub/admin.token` 或 `hub/.env` 的 `ZCODE_HUB_ADMIN_TOKEN`）、只回传 SHA-256 指纹，与本地已配对 hub 的管理令牌指纹比较；不匹配、远端文件缺失、SSH 失败或参数形如选项注入 → `upgrade-incorrect-hub`，零 rsync、零部署（令牌明文既不进 argv 也不进日志）。部署后自动执行服务器的 `release-cleanup.sh`（存在才执行；清理环节的任何异常都只标注 `cleanup`，不改变「已成功部署」的结论）。

### 生产实测数据（真实桌面，2026-12-09）

- 桌面原生 RPC 时延基线：历史读取 ≈3s（实测 2.8–3.8s）、权威状态读取（attach→detail→detach）≈5s（实测 4.7–5.6s）——等待引擎的自适应预算按此时延校准。
- 单次 `zcode_wait(timeout_ms=10800000)` 阻塞到任务完成再返回：实测 31s（读 3 个文件并汇总）与 249s（跨会话长任务）；期间无轮询、无读历史。
- hub 后台推进器：无调用方挂等时 40s 内把任务推进到 `completed`；之后同句柄 `zcode_wait` 70–100ms 秒回缓存。僵尸句柄（边界滚出/长时间无进展）自动转为 `unknown` 并标注原因，不再拖慢推进。
- 预算耗尽（如默认 45s 预算遇上更久的任务）返回 `working + wait_timed_out`，用同一句柄续等即可。

### 原生 Tasks（SEP-2663 `io.modelcontextprotocol/tasks`，实验性）

MCP 客户端以协议 `2026-07-28` 握手并在 `capabilities.extensions` 声明 `io.modelcontextprotocol/tasks` 后，服务端宣告该扩展；此时 `zcode_send_message` 的 `tools/call` 请求在 `_meta` 中带同一扩展 id 即按任务形态执行——返回扁平 `CreateTaskResult`（`resultType: 'task'`、`taskId`（= operation_id）、`status`、`ttlMs`、`pollIntervalMs`），随后 `tasks/get` / `tasks/cancel`（同样带 `_meta` 声明）轮询与取消；completed 任务的 `result` 内联最终工具结果（content + structuredContent 同源）。未声明扩展或旧协议日期的客户端零变化：同一调用照常内联返回。`tasks/update` 不支持（会话输入用 `zcode_resolve_interaction` 作答后重新 `tasks/get`）。`tasks/cancel` 只取消任务跟踪，不停止底层执行。

完成事件（W08）：创建请求 `_meta.progressToken` 存在时，任务被观察到终态即推送 `notifications/progress`（progressToken 回带，可恢复引用 = taskId）。**分层声明**：这是服务端可发的通知；「宿主在回合结束后自动唤醒 agent」取决于各 harness 是否消费该通知——本仓只对自带 stdio e2e 客户端实测（通知可达、tasks/get 可取结果），未对任何第三方 harness 实测自动唤醒，不对此做出承诺。参考实现 FastMCP 的客户端本身也是轮询驱动（fastmcp 789e88 client.py:249），不是自动唤醒的证据。句柄按传输侧保存：hub 句柄落盘 `DATA_DIR/operations.json`（hub 重启后可按原句柄续等；发送回执未确认的句柄载入为 `unknown`，此时人工核对会话，不自动重发），direct 句柄落盘本机凭据目录（MCP 常驻进程内跨调用有效）。本版等待为服务端有界退避的轻量状态查询（摘要级，非 full 历史轮询）；完成判据 = 本次 inputId 边界内助手消息静默且工具收尾 + 权威快照无 pending、无进行中工具。普通单轮回复不冒充开发 Goal 完成（Goal 范围不在本期）。

创建前先查 `models`，不模糊猜测模型 ID。`create` 可给 `--request-id <UUID>` 确定预期 `sess_<UUID>`；连接中断、结果未确认时，先按返回的会话 ID 查询，不直接重试创建。切换模型通过新建时指定准确 ID 完成，不修改其他对话的默认模型。

## 配置与排障

凭据默认在 `~/.ydt/zcode-remote/`，`ZCODE_REMOTE_HOME` 可覆盖；目录 0700、文件 0600。`auth.json` 是官方登录态，`config.json` 保存远控链接，`hub.json` 和 `codex-token` 是 hub 配对。工具结果不返回认证 token。

- 登录缺失/失效：`login --link '<远控链接>'`；hub 用户加 `--push`。
- 设备离线/连接超时：确认桌面 Web 远控已开启、链接有效。
- 终端被替换：关闭重复的 direct/官方网页连接，或统一经 hub。
- `sess_…` 是桌面对话 ID，可直接读取；独立 `zcode-executor` 的 `x_…` 是它自己的本地任务登记 ID。
- 协议兼容性按桌面版本自动检测：`zcode_status` / `zcode_list_devices` 回执带 `compatibility`（supported / unverified / unsupported / unknown；表见 `lib/compat.mjs`，当前 4.1 与 4.2 为 supported）。非兼容时的处理流程：先 `zcode-bridge upgrade --check` 看本地是否有可部署更新，再决定升级 hub 还是等协议包更新。跨平台 Chrome 路径分支经离线检查，真实桌面登录与对话验收在 Intel Mac / macOS 15 完成。

## 开发与许可证

```sh
npm test
npm pack --dry-run
```

零运行时 npm 依赖。离线/模拟检查不调用真实模型；真实 ake 对话验收范围与结果见源码仓库的 `docs/VALIDATION.md`，使用改进见 `docs/USABILITY.md`。

AGPL-3.0-only。vendored 协议的来源与各自许可证见 [NOTICE](NOTICE) 和 vendor 内的清单。
