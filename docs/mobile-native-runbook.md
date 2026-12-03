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
| Playwright 模块（过渡期） | `/Users/lidongxin/.npm/_npx/9833c18b2d85bc59/node_modules/playwright`（1.66.0-alpha；最终测试工程必须项目化锁定，见 DEV-17） |
| 官方 UI 检出（缓存） | `/private/tmp/zcode-web-build/repo` @ a4b44451（临时目录，DEV-01 会固定正式来源） |
| 截图读取 | `node` 无关；`bin-derived/screenshot-reader`（由 `swiftc -O tools/screenshot-reader.swift -o bin-derived/screenshot-reader` 编译；重编译命令同左） |

项目根目录：`/Users/lidongxin/Desktop/杂事/zcode-remote-bridge`（下称 `$ROOT`）。

## 1. 现有检查与构建（PRE-11 基线）

```sh
cd $ROOT
npm test                 # 20 项，~8s
node bin/zcode-remote.mjs status
bash web/build-web.sh    # 把 web/ 同步进官方工作区构建 bridge-mobile（产物 hub/web-dist 不自动更新）
```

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

切换前检查（每步都要留下命令输出证据）：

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

## 4. 原生服务探针（仅独占窗口内使用）

direct relay 会顶替 hub 槽位，所以 `tools/native-probe.mjs` 只能在候选窗口内运行
（此时生产 hub 容器已停，不会冲突）：

```sh
cd $ROOT
# 观察会话快照（pendingInteractions/inputRouting/revision）
node tools/native-probe.mjs snapshot --workspace <工作区路径> --session sess_xxx
# 探测/暂停 QA 交互的自动结束（4.1.2 是否提供该服务会如实返回）
node tools/native-probe.mjs snooze --workspace <路径> --session sess_xxx --interaction <id>
# 测试遗留 pending 的兜底清理
node tools/native-probe.mjs resolve --workspace <路径> --session sess_xxx --interaction <id> --option <optionId>
node tools/native-probe.mjs resolve --workspace <路径> --session sess_xxx --interaction <id> --answer '{"text":"..."}'
```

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
- Bash + 独立 Playwright（手机仿真、隔离、离线、trace）：过渡期样板
  `node .local/mobile-native/$RUN_ID/pre05-standalone.mjs`；
  正式 suite 由 DEV-17 建立在 `test/`（项目化锁定依赖后，运行命令回填此处）。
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
