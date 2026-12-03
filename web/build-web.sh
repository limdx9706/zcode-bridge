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
fi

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

echo "完成：hub/web-dist/ 已更新"
