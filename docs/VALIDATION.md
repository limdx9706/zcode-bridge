# 2026-12-03 通用 MCP 验收

## 结论

通用客户端 `zcode-bridge 0.3.0` 已在本机安装，支持 direct / hub / auto；服务端 hub 已更新到 0.3.0。原四个 MCP 工具兼容，新增模型目录与创建会话两个工具。既有 Codex MCP 入口继续指向本仓库，安装后的 MCP 入口已独立验收。

## ake 实机对话测试

通过官方远控接口和安装后的 stdio MCP 分别创建两个纯测试对话。每条测试均要求固定文本应答并禁止调用工具或操作文件。最终原始历史中的模型字段全部为 `new-provider-2/ake_code`，八条可见助手回复，工具调用数合计 0，两个会话均 idle。

| 会话 ID | 模型 | 可见消息 | 助手回复 | 工具调用 | 最终状态 |
| --- | --- | --- | --- | --- | --- |
| `sess_a18ebbdd-a052-46ed-ba81-bab244d68448` | new-provider-2/ake_code | 6 | 3 | 0 | idle |
| `sess_abe86edc-b905-4292-bac5-861777136827` | new-provider-2/ake_code | 10 | 5 | 0 | idle |

实际通过：

- 原生模型目录发现 → 精确指定 ake → 持久创建并读回首条用户/助手消息。
- direct CLI 追加并等待 → 当前 Codex MCP / hub 读到相同历史 → MCP / hub 继续追加。
- 安装后 stdio MCP 握手、六工具发现、模型目录、创建对话、列表标题/工作区筛选。
- 运行中提交 guide 和 queue 均获得 accepted；本次 guide 的即时回执 delivery=queue，最终原生用户消息标记 admittedDelivery=guide，并产生 `MCP_AKE_GUIDE_OK`。这证明插话请求接收与后续处理；不宣称强制中断当前模型输出。
- 排队 B 在 A 尚未完成时获得 delivery=queue；`--wait` 最终返回 `MCP_AKE_WAIT_OWN_OK`，没有把 A 的 `MCP_AKE_PRIOR_TURN_OK` 当作 B 的结果。
- 安装后 direct stdio 读取同一会话、limit=2、full 原始字段与 ake 模型字段；未知方法 -32601、错误参数 -32602、辅助模板列表空响应。
- 两种 stdio 进程关闭 stdin 后 exit=0，stderr 为空。

本机原始证据在 `.local/smoke-20261203/`：`final-summary.json`、`final-original-history.json`、`final-installed-history.json`、`installed-stdio-events.json`、`direct-stdio-report.json`、`mcp-tool-evidence.json`。这些运行记录不进入 npm 包。

## 离线及模拟检查

`npm test`：20 项通过，0 失败。范围包括传输选择、旧 hub 配对/部分配对、参数拒绝、串行释放、HTTP 认证失效和恢复、失败不重发或切传输、重定向拒绝、按 sid 定位与唤醒、被拒绝回执、旧/排队回复关联、模型发现/创建、协议兼容、分片/坏 JSON/超长行、EOF 中止请求、CLI 帮助与跨平台 Chrome 路径发现。

日志：`.local/all-tests-final.tap`。所有 lib/mcp/bin 的 mjs 语法检查与 `git diff --check` 通过。真实用户登录流程复用既有登录态，未重新执行浏览器登录或在其他操作系统实机验收。

## 安装包与共享 hub

- 客户端安装包：`dist/zcode-bridge-0.3.0.tgz`，SHA-256 `e1339736ec3e0ba157979919ee835bb00a2da93bed51193c7aa3aa3891000c22`。全局安装及独立空目录安装均通过；新用户无配置时 auto/direct 状态可发现。两个命令名 `zcode-bridge` / `zcode-remote` 可用。
- 安装包无运行时 npm 依赖，包含完整 vendor 归属与许可证；归档扫描未含运行凭据、令牌、Chrome profile、测试会话或部署数据。
- 共享 hub 只重建本项目容器；原端口、网络、Nginx、证书和手机页保持。旧镜像保留为 `zcode-bridge-hub:rollback-20261203`；源码备份 `/opt/zcode-bridge/ops/generic-mcp-20261203/source-before.tgz`。
- 部署前后 `.env`、三份 token 和 credentials.json 校验相同；运行镜像检查未包含这些令牌文件；HTTP 健康接口及真实业务已验证。
- npm 公共仓库发布未执行；当前交付为本机安装、源码与可分发 tarball。

## 执行器使用改进

独立 `zcode-executor 0.6.0-local.2` 的公开命令帮助与 x_/sess_ 接入指引已安装；8 项针对性检查、语法/文档版本检查和修改后的 Skill 验证通过。提交 `fd1c035`，使用记录在执行器项目 `docs/USABILITY.md`。

## 研发协作链路验收（0.17.0、0.17.1，2026-12-12）

验收使用专门的 ZCode 会话 `sess_7c38639e-0707-495b-a239-b4888bbc4eea`（模型 `opencode-go-messages/hy4-flash`）和 Git 仓库 `~/Desktop/杂事/zcode-bridge-acceptance/parking-fee`。插件的开发会话只承载开发任务。

| 项目 | 实测结果 |
| --- | --- |
| 发送即等待 | `zcode_task_submit` 一次调用约 100 秒返回，带回 5fc58c8→c0a7918 的代码增量、13 条执行记录、测试日志和 review_id。 |
| 独立验收与返工 | 主 Agent 读差异并运行取值，发现 `feeBetween(null, …)` 返回 832000。`zcode_task_review`（changes_requested、rework=true）一次调用派发修复并等待 88 秒，带回新的增量和证据，核对后 accepted。 |
| 续等预算 | 后台派发后，`view=wait` 带 `timeout_ms: 5000` 首次 5.0 秒返回 working；同一参数再次调用用全额预算，挂 37.9 秒到任务结束并带回完整证据。 |
| 本机证据归属 | 对真实 Hub 的设备列表核对本机判定：Mac（默认设备）为本机，两台 Windows 设备和未知设备为远程。 |
| 原生工具路径 | Codex 重启后加载 0.17.1，宿主等待预算 10800 秒、就绪状态为真。后台派发后，同一组参数（view=wait、timeout_ms: 5000）第一次 5.08 秒返回 working，第二次挂 32.38 秒到任务结束并带回完整证据；任务核对后验收通过。 |
| 会话不存在 | 派发到不存在的会话，1.1 秒返回 session-not-found 与桌面说明，任务记为 blocked，abandoned 结案。 |
| 回归 | 代码 `783ed16` 运行 `node --test --test-concurrency=3 test/*.test.mjs`：481 项通过，失败、跳过、取消为 0。 |

## 研发协作链路验收（0.17.2，2026-12-12）

0.17.2 在真实开发任务上验收。Codex 对话「一点停支付开发」驱动 ZCode 会话 `sess_223e8839-f96d-4ea1-9575-1ef28d5f6415`，工作区 `/Users/lidongxin/Desktop/ydt`，仓库 `ydt-cloud/ydt-record`，任务 `ydt-09C-1`。

| 项目 | 实测结果 |
| --- | --- |
| 跟踪丢失后的恢复 | 第 2 次执行的输入行滚出桌面历史窗口，等待返回 `unknown / boundary-scrolled-out`，任务记为 `tracking_lost`。`view=evidence` 用 12.1 秒按原会话核对归属，恢复为 `ready_for_review`，带回 `recovered_from` 和 80 条执行记录，`mvn -o test` 记录核对通过，返工单派发成功。 |
| 输入行记录 | 第 3 次执行 `op_67dbf7e84c88b6cff76621dd` 在投递后 23 毫秒记下输入行。回合 6.7 分钟、35 行历史，由订阅判定完成，边界漏读 0 次。 |
| 等待中断后的续等 | Codex 侧的等待调用被中断，Hub 继续跟到回合结束，任务进入 `ready_for_review`。对话用 `view=wait` 一次调用 4.1 秒取回增量、执行记录、测试结果和 review_id。 |
| 独立验收 | 对话对照本地提交 `fceb321`、`063dfb8`、全量日志与代码改动时间，`zcode_task_review` 2.7 秒 accepted。Hub 存档的缺项为空，自动压缩状态 accepted。 |
| 返工测试命令 | 返工单的 `fix.tests` 填任务书已有的 `mvn -o test > /tmp/ydt-record-09c1-full.log 2>&1`，受理并派发为第 3 次执行。 |
| 任务书校验回执 | 真实开发中两次派发被 `invalid-contract` 退回：一次计划步骤缺标题，一次 `interfaces: []`，回执只给出 `missing: ["plan"]`。计划步骤的 files、interfaces 现在接受空列表，`missing` 指到位置。对 Hub 实测：第 1 步文件和接口为空、第 2 步缺标题的任务书返回 `missing: ["plan[1].title"]`，任务未创建。 |
| 长回合 | `accept-0172-long-turn`（验收会话 `sess_7c38639e-0707-495b-a239-b4888bbc4eea`，仓库 `parking-fee`）：90 条命令逐条调用，共 95 次工具调用，一次调用挂 8.0 分钟。引擎只看得到最近 60 行、输入行已滚出窗口，仍由订阅判定完成：边界漏读 0 次，无 `unknown`，未进入 `tracking_lost`，执行方完成后 1.6 秒结算，证据由分页取回的 95 条执行记录生成。 |
| 验收回执 | 验收项的 evidence 引用执行记录里的事件时，回执的 `check_gaps` 指到具体引用（Hub 实测 `rows: unknown-evidence ev_…`），`missing` 只列仍需核实的测试。改用 `reviewer:0`、`reviewer:1`（主 Agent 自己复跑测试和核对提交）后 accepted。 |
| 回归 | 代码 `abb80c9` 运行 `node --test --test-concurrency=3 test/*.test.mjs`：487 项通过，失败、跳过、取消为 0。`463f76c` 运行 `node --test test/collaboration.test.mjs test/review-workflow.test.mjs test/task-actions.test.mjs test/mcp-tasks.test.mjs`：31 项通过。`6f97b28` 运行 `node --test test/collaboration.test.mjs test/review-workflow.test.mjs test/task-actions.test.mjs test/mcp-tasks.test.mjs test/workflow.test.mjs test/device-direct.test.mjs test/mcp-e2e.test.mjs`：51 项通过。 |

