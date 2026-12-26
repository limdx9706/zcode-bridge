# 原生手机远控改造：测试启动说明（runbook）

本文所有命令已在本机验证可执行；引用的脚本均真实存在于仓库或证据目录。
凭据只从 `~/.ydt/zcode-remote/` 与 `.local/`（0600）读取，任何命令不回显令牌。

## 0. 环境前提（PRE-02/03 已验证）

| 组件 | 路径/版本 |
| --- | --- |
| Node（桥/hub/测试） | `/usr/local/bin/node` = v22.23.2（node@22） |
| Node（官方 UI 构建） | `/usr/local/opt/node@26/bin/node` = v26.7.0 |
| pnpm | 全局 11.24.0；官方工作区按 packageManager 用 10.33.2 |
| Chrome（独立 Playwright） | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`（158） |
| Playwright 模块 | **已项目化锁定**（FIX-05，2026-12-04）：`package.json` devDependencies `playwright@1.65.2` + `package-lock.json`；`npm ci` 可复现，不再依赖 npx 缓存（旧缓存路径仅作历史参考） |
| 官方 UI 检出（缓存） | `/private/tmp/zcode-web-build/repo` = fork `limdx9706/ZCode@bridge-mobile`（/tmp 会被重启清空，`web/build-web.sh` 会自动重新克隆；构建产物回填 `hub/web-dist/` 并写入 build-info.json） |
| 截图读取 | `node` 无关；`bin-derived/screenshot-reader`（由 `swiftc -O tools/screenshot-reader.swift -o bin-derived/screenshot-reader` 编译；重编译命令同左） |

项目根目录：`/Users/lidongxin/Desktop/杂事/zcode-remote-bridge`（下称 `$ROOT`）。

## 1. 手机页构建与链路检查

```sh
cd $ROOT
node --test test/hub-mobile.test.mjs
node bin/zcode-remote.mjs status
bash web/build-web.sh    # 从 bridge-mobile 构建并同步至 hub/web-dist/
```

登录页和设备选择先加载。工作区会在设备列表可用时开始预加载，语言包随工作区一起加载。检查 `/build-info.json` 中的 Bridge 提交和 UI 提交是否匹配本次构建。

在设置了 `ZCODE_PHONE_TOKEN` 的环境中运行下列命令，用设备名和专用验收会话的唯一标题替换示例。

```sh
node tools/perf-timeline.mjs --device 'Mac' --search 'QA_SESSION' --label conversation
node tools/perf-timeline.mjs --device 'Mac' --file 'AGENTS.md' --search 'QA_SESSION' --label file
```

手机搜索默认选中会话。脚本等待第一条任务和聊天页输入框实际可见，检查单次握手、会话搜索的文件查询为零、文件搜索使用 Host 限量匹配。完整时间线和截图在 `.local/perf/`。加 `--file` 时选择当前工作区存在的文件名，单独记录文件首次建索引的耗时。

## 2. 候选 hub（隔离端口/数据/令牌）

```sh
cd $ROOT
RUN_ID=$(cat .local/mobile-native/current-run-id.txt)
bash .local/mobile-native/$RUN_ID/candidate-hub/start.sh start   # :18791, healthz
bash .local/mobile-native/$RUN_ID/candidate-hub/start.sh stop
curl -s http://127.0.0.1:18791/healthz
```

- 数据目录/令牌完全独立于生产 hub；QA 令牌在 `candidate-hub/env.json`（0600，禁止提交）。
- 候选 hub 不带 web-dist 时 GET / 返回 web-not-built 属预期；API 不受影响。
- 候选上游凭据经 admin API 推送（见 §3）。

## 3. 独占测试切换（计划 2.2.3；每次真实目标测试的强制流程）

**桌面桥槽位严格单 owner（已实测）：候选与生产的调用会互相顶替并各自静默重连（乒乓）。
真实窗口期间必须保证只有一个 hub 连接目标。**

优先使用维护控制器（RVT-08，2026-12-04 落地）——它封装了下面全部手工步骤并带
维护锁、PID 核验、独立看门狗与"恢复原状态"语义：

```sh
cd $ROOT
node tools/candidate-maintain.mjs status        # 看当前锁/候选/生产状态
node tools/candidate-maintain.mjs start         # 开窗：停生产容器 → 起候选 → healthz
node tools/candidate-maintain.mjs stop          # 关窗：先停候选 → 按原状态恢复生产
# 异常兜底（看门狗自动调用，也可人工执行）：
node tools/candidate-maintain.mjs recover
```

- 锁文件：`.local/mobile-native/maintain-lock-<run-id>.json`（0600，实现实际路径），记录
  操作者、原容器状态、候选 PID、恢复命令；stop 前核验 PID 仍是 `hub/server.mjs` 进程。
- 看门狗：detached 子进程轮询 lock——持有者进程失联或超过窗口（默认 3600s，`--keep-window`
  可调）自动 recover；recover 先杀候选（失去桥槽资格）再恢复生产，避免双 owner。
- 恢复语义：`productionBefore=running` 才 `docker start`；原本就停的不误启动。
  恢复错误写入锁文件并给最小人工命令（`ssh tencent 'docker start zcode-bridge-hub'`）。

手工流程（控制器不可用时的兜底，步骤与控制器一致）：

```sh
# 1) 生产 hub 状态（切换前基线）
TOKEN=$(cat ~/.ydt/zcode-remote/codex-token)
curl -s -H "authorization: Bearer $TOKEN" https://zcode-bridge.ldx9706.cloud/v1/status

# 2) 关闭所有已知的手机页轮询端（历史轮询会触发生产 hub 重连，打断候选）
#    本机 Chrome 的 zcode-bridge 标签页：导航到 about:blank 或关闭。

# 3)【预声明维护间隔开始】生产 hub 手机页/Codex hub 通道在此窗口内不可用
ssh tencent 'docker stop zcode-bridge-hub'          # 防止任何意外调用触发生产重连
```

接入候选：

```sh
# 4) 启动候选 hub
bash .local/mobile-native/$RUN_ID/candidate-hub/start.sh start

# 5) 推送桌面凭据（同 jwt+link；hub-test/credentials.json 是已核对的副本）
ADMIN=$(python3 -c "import json;print(json.load(open('.local/mobile-native/$RUN_ID/candidate-hub/env.json'))['ZCODE_HUB_ADMIN_TOKEN'])")
python3 - <<'PY' > /tmp/qa-creds.json
import json, os
creds = json.load(open(os.path.expanduser('~/.ydt/zcode-remote/hub-test/credentials.json')))
print(json.dumps({k: creds[k] for k in ('jwt', 'provider', 'name', 'link')}))
PY
curl -s -X PUT -H "authorization: Bearer $ADMIN" -H "content-type: application/json" \
  --data @/tmp/qa-creds.json http://127.0.0.1:18791/v1/admin/credentials && rm /tmp/qa-creds.json

# 6) 验证候选真实连通（经候选读桌面列表）
CODEX=$(python3 -c "import json;print(json.load(open('.local/mobile-native/$RUN_ID/candidate-hub/env.json'))['ZCODE_HUB_CODEX_TOKEN'])")
curl -s -H "authorization: Bearer $CODEX" "http://127.0.0.1:18791/v1/sessions?limit=3"
```

恢复（窗口结束，顺序固定）：

```sh
# 7) 先停候选（停止后它才不会与生产抢槽位）
bash .local/mobile-native/$RUN_ID/candidate-hub/start.sh stop

# 8) 再启动生产容器
ssh tencent 'docker start zcode-bridge-hub'

# 9) 验证生产恢复（真实调用一次，触发上游重连）
curl -s -m 100 -H "authorization: Bearer $TOKEN" "https://zcode-bridge.ldx9706.cloud/v1/sessions?limit=1"
```

异常回滚：任何一步失败，立即执行步骤 7→8→9；生产镜像回滚见 `deploy/deploy.sh`
所在 compose（`/opt/zcode-bridge/hub`，回滚镜像 `zcode-bridge-hub:rollback-20261203`）。

## 4. 原生服务探针（FIX-03，2026-12-04 重写）

**默认经候选 hub 的同一受管上游执行**（`/v1/admin/probe`，hub 进程内跑 nativeRequest），
不再建立 direct 桌面连接——direct 会顶替候选的桥槽位，禁止在候选在线时使用：

```sh
cd $ROOT
# 观察会话快照（attach → detail → detach；pendingInteractions/inputRouting/revision）
node tools/native-probe.mjs snapshot --workspace <工作区路径> --session sess_xxx
# 探测/暂停 QA 交互的自动结束（原生命令 sendConversationCommandV4
# type=snoozeInteractionAutoResolution，非服务方法；返回桌面 CommandAck）
node tools/native-probe.mjs snooze --workspace <路径> --session sess_xxx --interaction <id>
# 测试遗留 pending 的兜底清理（attach → respond → detach）
node tools/native-probe.mjs resolve --workspace <路径> --session sess_xxx --interaction <id> --option <optionId>
node tools/native-probe.mjs resolve --workspace <路径> --session sess_xxx --interaction <id> --answer '{"text":"..."}'
```

- 管理令牌默认从候选 `candidate-hub/env.json` 读取（0600，不回显）；也可 `--admin-token` 或
  `--via-hub http://127.0.0.1:18791` 指定。
- **direct 救援通道**：`--direct-force` 只在候选 hub 未运行（端口探测拒绝即退出）且独立于
  正式验收窗口时使用；runbook 的"只停生产容器即可跑 direct"是旧行为，作废。

## 5. QA 会话与真实交互触发（计划 2.3；DEV-03 窗口内首次执行）

1. QA 会话命名：`QA-native-<run-id>-<用途>`；工作区用 `/Users/lidongxin/Desktop/杂事`
   （已有授权范围内；不触碰用户业务会话内容）。
2. 触发 ake：ake 模型 = `new-provider-2/ake_code`（efforts=[disabled,enabled]，
   effort 用 `enabled`）。固定提示词模板：

   ```text
   QA_<run-id>：仅调用一次 AskUserQuestion 工具，询问一道单选题，题干包含字符串 QA_<run-id>，
   选项为「继续」「取消」。收到回答后只复述所选选项，不要读写任何文件，不要调用其他工具。
   ```

   发送渠道：独占窗口内经候选 hub `POST /v1/sessions/<id>/send`（或 CLI send --transport hub
   指向候选）。模型回复等待用 `wait_seconds`。
3. 观察：`node tools/native-probe.mjs snapshot ...` 查看 `pendingInteractions[kind=userInput]`
   与 interactionId；若快照显示自动回答即将生效，先 `snooze`（如实记录 supported 与否）。
4. 正式验收（PW-E07）必须用 Playwright 页面点击回答；`resolve` 命令只用于清理。
5. 记录 `modelSource`：真实 ake 产生 = `real-ake`；若隔离 QA 模型适配器介入 = `scripted-QA`
   （此时只能声称"真实桌面交互链路"，不能声称真实 ake 产生交互）。
6. 清理：QA 会话在窗口结束前停止等待；遗留 pending 用 probe resolve 兜底；
   QA 会话标记/归档在 PW-J08 统一处理。

## 6. Playwright（两条路径）

- MCP（可见页面操作、结构树）：扩展模式，无隔离 context（`Not allowed` 已知限制）；
  首连会弹前台，之后复用标签页、留在后台。
- Bash + 独立 Playwright（手机仿真、隔离、离线、trace）：**依赖已项目化锁定**
  （`npm ci` 后 `require('playwright')`，1.65.2 + 系统 Chrome 158）；
  过渡期样板 `node .local/mobile-native/$RUN_ID/pre05-standalone.mjs` 仍可对照；
  正式 suite 由 DEV-17 建立在 `test/`（运行命令回填此处）。
- 截图查看：`bin-derived/screenshot-reader <png> [--crop X,Y,W,H] [--sample X,Y,...]`
  （见台账头部说明：LLM 视觉通道缺失，OCR 结构化读取为当前查看方式）。

## 7. 证据目录

```text
.local/mobile-native/<run-id>/
  environment.json            # PRE-01~11 证据
  pingpong-hub.log            # 单 owner 顶替语义实测
  candidate-hub/              # 候选 hub：env.json(0600)/data/log/start.sh
  PW-*/attempt-*/             # 逐用例截图/trace/网络记录
```

`.local/` 已 gitignore；截图与 trace 保留本地，公开台账只写摘要与索引。

## 8. MCP 扩展真实验证（S6，0.4.0 新工具）

前置：按 §3 独占切换已执行（生产容器停、本地候选 hub 起于 18791、桌面凭据已推）。
只用精确 ake 模型 + 新建专用 QA 会话（§5 固定提示词），不触碰执行/监督会话。

```sh
# 1) 设备（≥2 台；is_default 为不带 device 时的默认）
zcode-bridge devices --transport hub
# 2) 新建 QA——在桌面用精确 ake 新建会话并让它只调用 AskUserQuestion（继续/取消）
# 3) 读状态与代答（permission 用 optionId；表单题用选项 value；多选题/多题表单重复 --option，多题间值重复时写 题号:选项）
zcode-bridge history --session <QA_sess> --state
zcode-bridge resolve --session <QA_sess> --interaction <id> --option <value>
# 3b) 选项不在可选项内 → invalid-option，桌面无变化（回执 interaction 列出可选项）
# 4) 停止：发一条长任务后
zcode-bridge stop --session <QA_sess>
# 5) 选另一台设备（只读；按 device_mid 取该设备当前在线的窗口）
zcode-bridge list --device <另一台 device_mid>
zcode-bridge status --device <另一台 device_mid>   # 回执 device 标注所选设备，并预热首连
# 6) 置顶/取消、归档清理 QA
zcode-bridge pin --session <QA_sess>
zcode-bridge archive --session <QA_sess>
# 7) stdio 真实进程复验（Codex 路径；--device 作为该进程的默认设备）
node bin/zcode-remote.mjs mcp --transport hub   # tools/list 应为 11
```

验收：每步回执 `ok:true` 且桌面侧可见对应变化（pending 清空 / 运行中断 / 置顶态 / 会话归档）；
失败项如实记录，任一 P1 失败不部署。完成后按 §3 恢复生产并验证 healthy。

0.4.1 评审修复在受控栈全绿；下列行为真实桌面尚未验证，下一窗口按上面步骤顺带补验：

- 多选题与多题表单的回执（`options` 形态，`answer_N` 为数组）、单题表单 `text` 自定义回答——真实桌面只验过单题单选；
- permission 类代答（受控栈已验；真实桌面的权限弹窗未验）；
- 设备换窗口后按 `device_mid` 选设备（受控栈已验）。
