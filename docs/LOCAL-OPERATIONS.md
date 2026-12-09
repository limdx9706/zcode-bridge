# 本机运维记录（2026-12-03 通用化前现场）

通用客户端的当前入口与限制以根目录 README.md 为准；本文件保留已部署站点和手机端的运维信息。

让 Codex 读 ZCode 会话，并把消息发进 **已有的桌面对话**。消息由桌面 app 自己的运行时执行，走的是 ZCode 官方远控通道（和手机远控网页同一条）。

- 阶段 0（本机终端）：已实测通过。
- 阶段 1（服务器 hub + Codex MCP 工具）：已实测通过。
- 阶段 2-1（hub 常驻共享桥）：已实测通过。
- 阶段 2-2（手机端页面）：已实测通过。手机上用**私密链接**直接登录（`node bin/zcode-remote.mjs phone-link` 打印，发去手机点开即用，令牌在 URL 片段里、不进服务器日志）；也可以手动打开 `https://zcode-bridge.ldx9706.cloud` 填手机令牌。功能：会话列表 / 读对话 / 发消息（含排队与插话）。

## 架构

```
Codex（Mac）──MCP──▶ mcp/server.mjs ──HTTPS+Codex token──┐
                                                          │
手机浏览器 ──HTTPS+手机 token──▶ hub 静态页 + /v1 业务接口 ─┤
                                                          ▼
                                              服务器 hub（常驻唯一远控终端，单座共享桥，
                                              Codex 请求优先于手机请求，按请求 ID 路由）
                                                          │
                                                     智谱 relay
                                                          │
                                              ZCode 桌面端（Mac）
```

- hub 在 `https://zcode-bridge.ldx9706.cloud`，替 Codex 和手机持有智谱凭据；下游只拿服务器签发的 token。
- hub 常驻一座共享桥连接桌面端：桌面端一个窗口同一时刻只承认一座桥，所以 Codex 与手机共用这一座，并发请求按 ID 路由、互不干扰，也不会顶掉官方手机远控网页之外的连接。
- 手机端页面（`web/`）复用官方 `@zcode/ui` 设计系统与 ai-elements 消息组件（原生观感），数据层是 hub 的同源 HTTP 业务接口，不碰官方 relay 协议。

## 目录

| 路径 | 作用 |
| --- | --- |
| `bin/zcode-remote.mjs` | 命令行：登录、配对、推送、直接读写会话 |
| `mcp/server.mjs` | 给 Codex 用的 MCP 工具（stdio，无依赖） |
| `hub/` | 服务器 hub（`server.mjs`、`upstream.mjs`、`Dockerfile`、`compose.yml`、`web-dist/`） |
| `web/` | 手机端页面源码（React + @zcode/ui；`build-web.sh` 在 ZCode monorepo 里构建，产物回 `hub/web-dist/`） |
| `deploy/deploy.sh` | 在服务器上执行的部署脚本 |
| `lib/` | 本机用的库：凭据存取、登录、CDP、终端编排、本地库查询 |
| `vendor/codex-mobile-bridge/` | 协议模块与许可证 |

依赖：Node ≥ 22（用到内置 `WebSocket`、`fetch`、`node:sqlite`），无需安装任何 npm 包。

## 日常使用

Codex 里直接调这四个工具（已注册为 MCP server `zcode_bridge`）：

| 工具 | 作用 |
| --- | --- |
| `zcode_list_sessions` | 按工作区 / 标题关键字列会话，拿会话 ID |
| `zcode_read_session` | 读某会话最近的正文、工具调用、思考过程。已知限制：单次最多返回桌面历史窗口（实测约 77–80 条），更早内容需 rowsRange 分页（本期不做） |
| `zcode_send_message` | 往已有对话发消息，可等回复；`mode` 为 `send` / `queue` / `guide` |
| `zcode_status` | 看 hub 是否持有凭据 |

命令行（在项目目录下）：

```sh
node bin/zcode-remote.mjs status
node bin/zcode-remote.mjs history --session sess_xxx --limit 20
node bin/zcode-remote.mjs send --session sess_xxx --text "内容" --wait 120
```

## 凭据失效时

hub 发现智谱返回 401，会给 Codex 回 `upstream-login-required`，Codex 会提示你：

```sh
cd ~/Desktop/杂事/zcode-remote-bridge
node bin/zcode-remote.mjs login --push     # 弹出专用 Chrome 登录，成功后自动推给服务器
```

桌面端停止再重开 Web 远程控制后，远控链接会变。此时执行：

```sh
node bin/zcode-remote.mjs login --link "<新链接>" --push
```

登录态还在时不会要求重新登录，只会更新链接并推送。

## 服务器运维

- 项目目录 `/opt/zcode-bridge/`，compose 项目名 `zcode-bridge`，容器 `zcode-bridge-hub`，监听 `127.0.0.1:18790`，公网入口走宿主机 Nginx。
- 数据：`/opt/zcode-bridge/data/credentials.json`（0600，智谱 JWT 与远控链接）。
- 令牌：`/opt/zcode-bridge/hub/admin.token`（Mac 推送凭据用）、`hub/codex-token`、`hub/phone-token`（手机页面用），都在 `.env` 里。
- 手机页面：`hub/web-dist/` 随仓库走、打进镜像；在 Mac 上改完 `web/` 源码后跑 `bash web/build-web.sh` 重新构建再部署。
- 证书：Let's Encrypt，`zcode-bridge.ldx9706.cloud`，续期钩子 `/etc/letsencrypt/renewal-hooks/deploy/zcode-bridge-nginx-reload`。

更新或重新部署：

```sh
rsync -az --delete \
  --exclude 'hub/.env' --exclude 'hub/*.token' --exclude 'hub/codex-token' --exclude 'hub/phone-token' \
  --exclude 'data/' \
  lib vendor hub deploy bin mcp web .dockerignore README.md tencent:/opt/zcode-bridge/
ssh tencent 'cd /opt/zcode-bridge && bash deploy/deploy.sh && sudo /usr/local/bin/release-cleanup.sh'
```

注意：`hub/*.token` 这个排除盖不住 `hub/codex-token` / `hub/phone-token`（连字符、没有点），所以单独列出；漏了会被 `--delete` 删掉（deploy.sh 每次也会从 `.env` 幂等重建这三个文件）。

查看日志或重启：

```sh
ssh tencent 'docker logs --tail 50 zcode-bridge-hub'
ssh tencent 'cd /opt/zcode-bridge && docker compose -f hub/compose.yml restart'
```

吊销 Codex 的访问：在服务器上改 `.env` 里的 `ZCODE_HUB_CODEX_TOKEN` 并重启容器，再在 Mac 上重新配对。

## 本机凭据

都在 `~/.ydt/zcode-remote/`（目录 0700、文件 0600）：

| 文件 | 内容 |
| --- | --- |
| `auth.json` | 智谱账号 JWT（推送来源） |
| `config.json` | 远控链接 |
| `hub.json` | hub 地址与管理 token（`pair` 写入） |
| `codex-token` | hub 签发的 Codex token（MCP 工具读取） |
| `chrome-profile/` | 登录用的专用 Chrome profile |

任何命令都不打印 JWT 或 token；取凭据在本地进程内完成。

## 已知限制

- **闲置会话要先唤醒。** 4.1.x 起会话有显式生命周期，读写前必须调 `ensureSessionReady`，否则报 `-32004 Session runtime is not ready`。工具已内置。
- **凭据没有过期时间字段。** 只能在智谱返回 401 时发现失效。
- **终端互踢（已解）。** 阶段 2 起 hub 常驻一座共享桥，Codex 与手机页面都经它中转、不再各占终端名额；官方手机远控网页若同时打开仍会同角色互踢（它重连会顶掉 hub，hub 90 秒内自动重连恢复）。
- **搜会话目前只按标题。** 关键词全文检索用 cass 主分支（已含 ZCode 连接器，本机已装；发布版 0.11.0 还没有）。
- **版本兼容性自动检测。** 协议对着 ZCode 4.1.x / 4.2.x 验证；`zcode_status` / `zcode_list_devices` 回执带 `compatibility` 字段（supported / unverified / unsupported / unknown，表见 `lib/compat.mjs`）。协议兼容的桌面端升级不需要动 hub（hub 会自动重连）；非兼容时先 `zcode-bridge upgrade --check`，再决定升级 hub 还是等 `vendor/` 协议包更新（一键部署命令见上节）。

## 许可证

`vendor/codex-mobile-bridge/` 下的代码来自 [try2love/codex-mobile-bridge](https://github.com/try2love/codex-mobile-bridge)（AGPL-3.0，提交 `4fff151`，2026-11-27），其中 `vendor/zcode-official.mjs` 是 [zai-org/ZCode](https://github.com/zai-org/ZCode)（Apache-2.0）的协议源码打包，来源与文件清单见其 `manifest.json` 与 `NOTICE.md`。本项目自写的部分同样按 AGPL-3.0 提供。
