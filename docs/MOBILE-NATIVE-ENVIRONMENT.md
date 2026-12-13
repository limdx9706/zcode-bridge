# ZCode 执行环境核查

核查日期：2026-12-03（Asia/Shanghai）。项目：`/Users/lidongxin/Desktop/杂事/zcode-remote-bridge`。

## 1. 结论

**本机已有可供 ZCode 使用的 Playwright 执行路径，实际浏览器检查已通过，可以开始实施。** 不需要额外硬件，也不需要先升级全局软件。

已验证：配置中的 Playwright MCP 可以启动、列工具、打开站点、调整尺寸、读取页面和截图；独立 Playwright 可以使用系统 Chrome 进行手机触控仿真、两个上下文隔离、实际手机令牌登录、真实桌面会话列表读取、离线/恢复及 trace 记录。

这证明开发与验收所需的基础工具可执行，不代表原生 UI 集成已经完成。协议兼容、远程 scope、共享连接调度等是计划中的开发工作，不能把它们当成环境已自动解决。

当前预检没有启动候选 hub、创建独立 QA 窗口或验证原生问题触发。它们按计划 PRE-08/DEV-03 在实施初期落实；不得把本报告改写成“候选真实链路已预先通过”。工具路径已经实际跑通，未来候选的接入和兼容切片仍需用实际代码证明。

## 2. 已执行的检查与结果

| 检查 | 观察结果 | 结论 |
| --- | --- | --- |
| 本机项目 Git | 起草时基线 `a82c84d`，应用源码无本轮修改 | 可建立文档和实施基线 |
| 桥服务运行时 | `/usr/local/bin/node` 为 `v22.23.2` | 满足当前 bridge 的 Node ≥22 |
| UI 可用运行时 | `/usr/local/opt/node@26/bin/node` 为 `v26.7.0`，已存在 | 可以满足官方 UI 根包声明的 Node ≥24，不需修改全局默认 Node |
| 包管理器 | 全局 pnpm `11.24.0`；在现有官方工作区调用时实际选用 `10.33.2` | 记录实际工作区版本，不能只看全局版本 |
| 当前 UI 构建 | 使用 Node 26 执行 `pnpm --filter @zcode/bridge-mobile build`，退出 0，Vite 构建成功 | 已有 UI 构建路径可用；没有把 dist 同步回本项目或部署 |
| 官方整仓约束 | 根包 Node ≥24；apps/zcode-cli 声明精确 `24.14.0`，Node 26 下有 engine warning | 本次只验证 UI 包构建，不声称整仓 CLI 构建通过；不要为本任务盲跑整仓构建 |
| ZCode MCP 配置 | `~/.zcode/cli/config.json` 的 `mcp.servers.playwright`，Node 22＋本地 MCP CLI＋`--extension` | 使用现有配置验证，未修改登录凭据或注册项 |
| MCP 启动与工具发现 | 原样启动配置，initialize/tools/list 成功；25 个 browser 工具 | 服务可调用；将来会话中若工具未暴露，可用 Bash 独立路径继续 |
| MCP 页面访问 | 新 tab，390×844，访问正式站点，snapshot 和截图成功 | 看到了实际 ZCode 页面和会话列表；截图已打开查看 |
| 独立 Playwright | 系统 Chrome `158.0.8127.107`，headless，390×844，isMobile=true，hasTouch=true | 启动与触控仿真通过；只读观测 innerWidth=390、maxTouchPoints=1 |
| 真实登录与列表 | 新 context 从登录页填有效手机令牌、tap 连接，等待真实列表首项可见 | 页面和真实 API 链路可达；未发送模型消息 |
| 两端隔离 | 第二个 newContext 访问站点仍出现登录页 | 存储/认证隔离成功，不依赖扩展的 context 创建 |
| 离线与恢复 | context.setOffline(true/false)，恢复后 tap 刷新，列表仍可见 | 网络控制能力可用；不代表所有产品恢复用例已验收 |
| 页面脚本异常 | 独立浏览器检查收集 pageerror，结果为空 | 本次最小流程未见 pageerror；不扩大为所有 console/network 全绿 |
| hub 状态 | `0.3.0`，upstream connected，桌面 `4.1.2`，queued=0 | 核查时桌面远控可用 |
| 公网入口 | `GET /`、`GET /healthz` 均 200 | 站点与健康接口可达；不能以 HEAD 根路径的 401 误判 |
| SSH 与容器 | `ssh tencent` 只读检查成功，`zcode-bridge-hub` running/healthy | 可读取部署环境；未进行部署或重启 |
| 现有自动检查 | `npm test`：20 项通过，0 失败、0 跳过；约 7.5 秒 | 当前 bridge 检查可执行，不替代新实现后的 Playwright |

既有 Node 检查的结果与日志见本地 `existing-tests.tap`，不能把本次检查当成新开发后的回归。

## 3. 已发现的工具限制与可执行解决路径

### 扩展模式的隔离上下文

实际 `browser_tabs` 使用 `isolatedContext` 返回：`Target.createBrowserContext: Not allowed`。这不是项目 UI 缺陷，也不是靠重试就能完成的测试。

解决路径已实测：用 Bash 启动独立 Playwright，`chromium.launch({channel:'chrome', headless:true})`，再 `browser.newContext({isMobile:true, hasTouch:true, viewport:{width:390,height:844}})`。两个 context 和离线切换均成功。ZCode 可直接执行脚本，不必变更 MCP 配置。

### 截图路径

本次曾将 URL 编码的 pathname 当成本地路径，触发截图根目录校验。改用支持的相对文件名后截图成功。正式测试应使用实际本地路径及工具允许的输出目录；需要 URL 转路径时使用 `fileURLToPath()`。

### 当前缓存与浏览器引擎

已验证的 Playwright 缓存模块：

```text
/Users/lidongxin/.npm/_npx/9833c18b2d85bc59/node_modules/playwright
Playwright: 1.66.0-alpha-2026-11-18
@playwright/mcp: 0.0.86
Chrome: /Applications/Google Chrome.app/Contents/MacOS/Google Chrome
```

这套 Playwright 所需的 WebKit 缓存当前不在预期位置。本任务的强制浏览器矩阵使用已验证的 Chromium；不把安装额外引擎作为启动或完成门禁。最终测试工程必须将依赖项目化并锁定，避免依赖 npx 缓存长期存在。

## 4. 资源和实施前仍要处理的事项

- 本机数据盘核查时可用约 105 GiB，适合本机构建和保存测试证据。
- 服务器系统盘约 2.3 GiB 可用、使用率 95%；可用内存约 1.2 GiB，swap 已满。现有容器健康，但不适合在上面安装/构建整个官方 monorepo。候选本机构建，发布前重新做容量检查。
- 按既有维护说明，`/root/data/disk` 应为独立云盘；本次 `sudo findmnt -T /root/data/disk` 返回 `/dev/vda2`，`lsblk` 只看到 40G 的 vda，没有看到预期的 100G 数据盘。没有执行挂载或迁移。发布前必须按实际磁盘和挂载盘点，不按历史路径认定容量；这不阻塞本地开发与 Playwright。
- 目前服务器 Compose 的 hub 内存上限为 256 MiB。新增持续事件/多目标连接后，需要依据受控负载结果调整预算，不能未经测量声称原资源必然足够。
- 官方 UI 检出与 vendor 协议 revision 不同；当前实现拒绝远程身份。这些必须先做兼容切片，是开发门禁，不是要求用户补设备。
- 真实候选测试不能启动第二个上游与现有 hub 抢同一目标。需要接入现有 hub，或在已经安排好回退的独占测试窗口切换。受控夹具可以完全独立运行。

## 5. 本地证据与复跑方式

本次最小检查脚本和证据位于（Git 忽略目录，未含入提交）：

```text
/Users/lidongxin/Desktop/杂事/zcode-remote-bridge/.local/mobile-native-preflight-20261203/
  probe-mcp.mjs
  mcp-tools.json
  browser-smoke.mjs
  browser-smoke.json
  chromium-mobile-session-list.png
  chromium-mobile-environment-trace.zip
  mcp-output/mobile-env-mcp-390.png
  existing-tests.tap
```

在项目目录可复跑：

```sh
node .local/mobile-native-preflight-20261203/probe-mcp.mjs inventory
node .local/mobile-native-preflight-20261203/browser-smoke.mjs
node bin/zcode-remote.mjs status
npm test
```

`browser-smoke.mjs` 在内存中调用现有 phone-link 命令取得手机令牌，然后通过实际登录表单输入；不打印凭据。它检查登录、真实列表、隔离 context、离线控制和 pageerror，不检查消息发送及全部产品恢复。trace 保持本地。

不要把临时检查脚本当作最终 suite：正式项目需要计划中完整的 PW 台账、候选目标配置、console/network 检查、功能断言和证据索引。

本轮未安装/升级软件，未修改全局 PATH、ZCode MCP 配置、服务器、令牌或应用源码；复用了既有 Node/Chrome/Playwright 和构建工作区。检查证据保留在上述本地目录；UI 构建输出保留在临时官方工作区的 `packages/bridge-mobile/dist/`，未同步或发布。

## 6. 文档交付检查

主计划包含 12 项前置检查、19 项开发条目、85 项固定 Playwright 用例和 10 项完成门禁，另要求按官方功能盘点追加用例。编号唯一、文档链接、Markdown 表格和代码块检查通过，摘要保存在本地 `document-audit.json`。

独立阅读复核通过。依赖回答的优先级继承、真实子场景范围、原生交互触发、硬断桥对账、最终生产构建以及可量化负载门槛已写入计划，并同步到 prompt。85 项是未来实施的验收清单，本轮没有宣称已执行它们。
