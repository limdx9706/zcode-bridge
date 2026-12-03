# zcode-remote-bridge

让 Codex 读 ZCode 会话，并把消息发进 **已有的桌面对话**。消息由桌面 app 自己的运行时执行，走的是 ZCode 官方远控通道（和手机远控网页同一条）。

- 阶段 0（本机终端）：已实测通过。
- 阶段 1（服务器 hub + Codex MCP 工具）：已实测通过。
- 阶段 2（手机经 hub 接入、多路合流）：未开始。

## 架构

```
Codex（Mac）──MCP──▶ mcp/server.mjs ──HTTPS+Codex token──▶ 服务器 hub
                                                         │ 按需充当官方远控终端
                                                    智谱 relay
                                                         │
                                              ZCode 桌面端（Mac）
```

- hub 在 `https://zcode-bridge.ldx9706.cloud`，替 Codex 持有智谱凭据；Codex 只拿服务器签发的 token。
- 阶段 1 里 hub 每个请求连一次上游、做完即断，不长期占用终端名额。

## 目录

| 路径 | 作用 |
| --- | --- |
| `bin/zcode-remote.mjs` | 命令行：登录、配对、推送、直接读写会话 |
| `mcp/server.mjs` | 给 Codex 用的 MCP 工具（stdio，无依赖） |
| `hub/` | 服务器 hub（`server.mjs`、`Dockerfile`、`compose.yml`） |
| `deploy/deploy.sh` | 在服务器上执行的部署脚本 |
| `lib/` | 本机用的库：凭据存取、登录、CDP、终端编排、本地库查询 |
| `vendor/codex-mobile-bridge/` | 协议模块与许可证 |

依赖：Node ≥ 22（用到内置 `WebSocket`、`fetch`、`node:sqlite`），无需安装任何 npm 包。

## 日常使用

Codex 里直接调这四个工具（已注册为 MCP server `zcode_bridge`）：

| 工具 | 作用 |
| --- | --- |
| `zcode_list_sessions` | 按工作区 / 标题关键字列会话，拿会话 ID |
| `zcode_read_session` | 读某会话最近的正文、工具调用、思考过程 |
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
- 令牌：`/opt/zcode-bridge/hub/admin.token`（Mac 推送凭据用）、`hub/codex-token`，都在 `.env` 里。
- 证书：Let's Encrypt，`zcode-bridge.ldx9706.cloud`，续期钩子 `/etc/letsencrypt/renewal-hooks/deploy/zcode-bridge-nginx-reload`。

更新或重新部署：

```sh
rsync -az --delete --exclude 'hub/.env' --exclude 'hub/*.token' --exclude 'data/' \
  lib vendor hub deploy bin mcp .dockerignore README.md tencent:/opt/zcode-bridge/
ssh tencent 'cd /opt/zcode-bridge && bash deploy/deploy.sh && sudo /usr/local/bin/release-cleanup.sh'
```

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
- **终端互踢。** hub 每次连接都会把手机远控网页踢一次，手机 2–5 秒后自动重连；60 秒内第二次被踢才需要手动恢复。阶段 2 的多路合流会消除这一点。
- **搜会话目前只按标题。** 关键词全文检索依赖 cass（ZCode 支持尚未发布，需从主分支编译）。
- **跟版本绑定。** 协议对着 ZCode 4.1.2 / CLI 0.18.3 验证，升级后可能需要同步更新 `vendor/`。

## 许可证

`vendor/codex-mobile-bridge/` 下的代码来自 [try2love/codex-mobile-bridge](https://github.com/try2love/codex-mobile-bridge)（AGPL-3.0，提交 `4fff151`，2026-11-27），其中 `vendor/zcode-official.mjs` 是 [zai-org/ZCode](https://github.com/zai-org/ZCode)（Apache-2.0）的协议源码打包，来源与文件清单见其 `manifest.json` 与 `NOTICE.md`。本项目自写的部分同样按 AGPL-3.0 提供。
