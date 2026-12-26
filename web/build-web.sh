#!/usr/bin/env bash
# 构建手机端页面：把 web/ 同步进 ZCode monorepo（@zcode/ui 只在 workspace 内可用），
# 构建产物同步回 hub/web-dist/ 随仓库走、打进 hub 镜像。
#
# 用法：bash web/build-web.sh
# 环境变量：
#   ZCODE_REPO  monorepo 位置（默认 /tmp/zcode-web-build/repo；不存在则按固定提交克隆）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="${ZCODE_REPO:-/tmp/zcode-web-build/repo}"
FORK_URL="https://github.com/limdx9706/ZCode"
FORK_BRANCH="bridge-mobile"

if [ ! -d "${REPO}/packages/ui" ]; then
  echo "==> 克隆 fork ${FORK_URL} 分支 ${FORK_BRANCH} 到 ${REPO}"
  mkdir -p "$(dirname "${REPO}")"
  git clone --filter=blob:none -b "${FORK_BRANCH}" "${FORK_URL}" "${REPO}"
else
  # 来源校验：已存在的检出必须在 bridge-mobile 分支且与远端同步
  ACTUAL_BRANCH="$(git -C "${REPO}" rev-parse --abbrev-ref HEAD)"
  if [ "${ACTUAL_BRANCH}" != "${FORK_BRANCH}" ]; then
    echo "错误：${REPO} 在分支 ${ACTUAL_BRANCH}，应为 ${FORK_BRANCH}；删除该目录或用 ZCODE_REPO 指向干净检出" >&2
    exit 1
  fi
  git -C "${REPO}" pull --ff-only origin "${FORK_BRANCH}"
  echo "==> 来源校验通过：${REPO} @ ${FORK_BRANCH} $(git -C "${REPO}" rev-parse --short HEAD)"
fi
PROTOCOL_REV="$(python3 -c "import json;print(json.load(open('${ROOT}/vendor/codex-mobile-bridge/zcode-official/vendor/manifest.json'))['revision'])")"
BRIDGE_SHA="$(git -C "${ROOT}" rev-parse HEAD)"
UI_SHA="$(git -C "${REPO}" rev-parse HEAD)"

echo "==> 同步 web/ -> ${REPO}/packages/bridge-mobile/"
rsync -a --delete --exclude node_modules --exclude dist "${ROOT}/web/" "${REPO}/packages/bridge-mobile/"

echo "==> pnpm install（workspace 链接）"
cd "${REPO}"
# 远控入口直接引用 packages/web 的适配层，构建需要两个包和各自的依赖。
pnpm --filter @zcode/bridge-mobile... --filter @zcode/web... install --prefer-offline --ignore-scripts --no-frozen-lockfile

echo "==> vite build"
pnpm --filter @zcode/bridge-mobile build

echo "==> 产物同步回 hub/web-dist/"
mkdir -p "${ROOT}/hub/web-dist"
rsync -a --delete "${REPO}/packages/bridge-mobile/dist/" "${ROOT}/hub/web-dist/"

# 构建信息落盘：页面运行时可通过 /build-info.json 报告来源，测试用它核对 buildId
BUILD_ID="${BRIDGE_SHA:0:12}-ui${UI_SHA:0:8}"
cat > "${ROOT}/hub/web-dist/build-info.json" <<JSON
{
  "buildId": "${BUILD_ID}",
  "bridgeGitSha": "${BRIDGE_SHA}",
  "uiCommit": "${UI_SHA}",
  "uiSource": "limdx9706/ZCode@bridge-mobile",
  "protocolRevision": "${PROTOCOL_REV}",
  "builtAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
JSON

echo "完成：hub/web-dist/ 已更新（buildId ${BUILD_ID}，协议 ${PROTOCOL_REV:0:12}）"
