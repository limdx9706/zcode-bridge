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
PINNED_COMMIT="a4b44451" # 2026-11-23，与已验证的协议模块同批

if [ ! -d "${REPO}/packages/ui" ]; then
  echo "==> 克隆 ZCode monorepo 到 ${REPO}（固定提交 ${PINNED_COMMIT}）"
  mkdir -p "$(dirname "${REPO}")"
  git clone --filter=blob:none https://github.com/zai-org/ZCode "${REPO}"
  git -C "${REPO}" checkout "${PINNED_COMMIT}"
else
  # 来源校验：已存在的检出必须正好停在固定提交，否则拒绝构建（不能拿未知来源的 dist 当基线）
  ACTUAL_HEAD="$(git -C "${REPO}" rev-parse HEAD)"
  if [ "${ACTUAL_HEAD}" != "$(git -C "${REPO}" rev-parse "${PINNED_COMMIT}^{commit}")" ]; then
    echo "错误：${REPO} HEAD=${ACTUAL_HEAD} 不是固定提交 ${PINNED_COMMIT}；删除该目录或用 ZCODE_REPO 指向干净检出" >&2
    exit 1
  fi
  echo "==> 来源校验通过：${REPO} @ ${ACTUAL_HEAD}"
fi
PROTOCOL_REV="$(python3 -c "import json;print(json.load(open('${ROOT}/vendor/codex-mobile-bridge/zcode-official/vendor/manifest.json'))['revision'])")"
BRIDGE_SHA="$(git -C "${ROOT}" rev-parse HEAD)"

echo "==> 同步 web/ -> ${REPO}/packages/bridge-mobile/"
rsync -a --delete --exclude node_modules --exclude dist "${ROOT}/web/" "${REPO}/packages/bridge-mobile/"

echo "==> pnpm install（workspace 链接）"
cd "${REPO}"
pnpm install --prefer-offline

echo "==> vite build"
pnpm --filter @zcode/bridge-mobile build

echo "==> 产物同步回 hub/web-dist/"
mkdir -p "${ROOT}/hub/web-dist"
rsync -a --delete "${REPO}/packages/bridge-mobile/dist/" "${ROOT}/hub/web-dist/"

# 构建信息落盘：页面运行时可通过 /build-info.json 报告来源，测试用它核对 buildId
BUILD_ID="${BRIDGE_SHA:0:12}-ui${PINNED_COMMIT:0:8}"
cat > "${ROOT}/hub/web-dist/build-info.json" <<JSON
{
  "buildId": "${BUILD_ID}",
  "bridgeGitSha": "${BRIDGE_SHA}",
  "uiCommit": "$(git -C "${REPO}" rev-parse HEAD)",
  "protocolRevision": "${PROTOCOL_REV}",
  "builtAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
JSON

echo "完成：hub/web-dist/ 已更新（buildId ${BUILD_ID}，协议 ${PROTOCOL_REV:0:12}）"
