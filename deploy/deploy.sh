#!/usr/bin/env bash
# 在服务器上执行：bash deploy/deploy.sh
# 独立 compose 项目（zcode-bridge），数据在 /opt/zcode-bridge/data，只发布到宿主机回环，公网入口走宿主机 Nginx。
# 证书：certbot webroot，沿用本机现有的共享 ACME 目录；首次先起 80 端口站点完成验证，再补 443。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DOMAIN="${ZCODE_BRIDGE_DOMAIN:-zcode-bridge.ldx9706.cloud}"
NAME="zcode-bridge"
PORT="18790"
DATA_DIR="/opt/${NAME}/data"
ACME_WEBROOT="/var/www/leeds-timetable"
LIVE_DIR="/etc/letsencrypt/live/${DOMAIN}"
NGINX_SITE="/etc/nginx/sites-available/${DOMAIN}"

cd "${ROOT}"
[ -f hub/compose.yml ] || { echo "找不到 hub/compose.yml，请在项目目录内执行" >&2; exit 1; }

echo "==> 1/6 令牌与数据目录"
umask 077
if [ ! -f hub/.env ]; then
  ADMIN="$(openssl rand -hex 32)"
  CODEX="$(openssl rand -hex 32)"
  PHONE="$(openssl rand -hex 32)"
  printf 'ZCODE_HUB_ADMIN_TOKEN=%s\nZCODE_HUB_CODEX_TOKEN=%s\nZCODE_HUB_PHONE_TOKEN=%s\n' "${ADMIN}" "${CODEX}" "${PHONE}" > hub/.env
  printf '%s' "${ADMIN}" > hub/admin.token
  printf '%s' "${CODEX}" > hub/codex-token
  printf '%s' "${PHONE}" > hub/phone-token
  echo "    已生成管理/Codex/手机三个 token（hub/*.token，0600）"
else
  # 老部署补手机令牌
  if ! grep -q ZCODE_HUB_PHONE_TOKEN hub/.env 2>/dev/null; then
    PHONE="$(openssl rand -hex 32)"
    printf 'ZCODE_HUB_PHONE_TOKEN=%s\n' "${PHONE}" >> hub/.env
    echo "    已补生成手机 token"
  else
    echo "    沿用已有令牌"
  fi
fi
# 便捷文件幂等修复：rsync 的 *.token 排除盖不住 codex-token/phone-token（连字符无点），
# --delete 可能删掉它们；每次部署都从 .env 重建，保证 hub/*.token 与 .env 一致。
grep "^ZCODE_HUB_ADMIN_TOKEN=" hub/.env | cut -d= -f2 > hub/admin.token
grep "^ZCODE_HUB_CODEX_TOKEN=" hub/.env | cut -d= -f2 > hub/codex-token
grep "^ZCODE_HUB_PHONE_TOKEN=" hub/.env | cut -d= -f2 > hub/phone-token
sudo install -d -m 700 -o 1000 -g 1000 "${DATA_DIR}"

echo "==> 2/6 构建并启动容器"
# 本机磁盘余量小：构建前先清构建缓存（见 AGENTS.md「发布防膨胀机制」）
docker builder prune -af >/dev/null 2>&1 || true
docker compose -f hub/compose.yml up -d --build --remove-orphans
for _ in $(seq 1 30); do
  if curl -fsS -m 2 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS -m 2 "http://127.0.0.1:${PORT}/healthz" >/dev/null || { docker logs --tail 30 zcode-bridge-hub >&2; exit 1; }
echo "    hub 已在 127.0.0.1:${PORT} 就绪"

write_nginx() {
  # $1 = full | http-only
  # WS 升级映射：页面经 wss://…/ws2/terminal 连 hub，nginx 必须透传 Upgrade 头
  #（2026-12-05 实测：缺 Upgrade 透传时 ws2 握手必败，页面卡在设备→首页）。
  sudo tee "${NGINX_SITE}" >/dev/null <<EOF
map \$http_upgrade \$connection_upgrade {
    default upgrade;
    ''      '';
}
server {
    listen 80;
    server_name ${DOMAIN};
    location ^~ /.well-known/acme-challenge/ { root ${ACME_WEBROOT}; }
    location / { return 301 https://\$host\$request_uri; }
}
EOF
  if [ "$1" = "full" ]; then
    sudo tee -a "${NGINX_SITE}" >/dev/null <<EOF
server {
    listen 443 ssl;
    server_name ${DOMAIN};
    ssl_certificate ${LIVE_DIR}/fullchain.pem;
    ssl_certificate_key ${LIVE_DIR}/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    client_max_body_size 256k;
    # 入口 JS 7.3MB：不压缩首屏要 ~20s。全局 gzip 只压 text/html 且 gzip_proxied 默认 off，
    # 代理响应必须在站点级显式开启（2026-12-05 实测 7.3MB→~1.8MB）。
    gzip on;
    gzip_proxied any;
    gzip_comp_level 5;
    gzip_min_length 1024;
    gzip_vary on;
    gzip_types text/javascript application/javascript application/json text/css image/svg+xml application/wasm;
    add_header Strict-Transport-Security "max-age=31536000" always;
    # WebSocket（页面 ws2 通道）：必须 Upgrade/Connection 升级透传 + 长读超时
    location ^~ /ws2/ {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
    location / {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Connection "";
        proxy_buffering off;
        # P1 等待上限默认 3h（10800s）：POST /v1/operations/wait 单次挂满长任务全程，
        # 读超时必须大于等待预算（11000s），否则 nginx 先掐断长等待连接
        proxy_read_timeout 11000s;
    }
}
EOF
  fi
  sudo ln -sfn "${NGINX_SITE}" "/etc/nginx/sites-enabled/${DOMAIN}"
  sudo nginx -t >/dev/null && sudo systemctl reload nginx
}

echo "==> 3/6 Nginx 站点"
if sudo test -f "${LIVE_DIR}/fullchain.pem"; then write_nginx full; else write_nginx http-only; fi

echo "==> 4/6 证书"
if ! sudo test -f "${LIVE_DIR}/fullchain.pem"; then
  sudo certbot certonly --webroot -w "${ACME_WEBROOT}" -d "${DOMAIN}" --non-interactive --agree-tos --keep-until-expiring
  write_nginx full
fi
echo "    ${DOMAIN} 证书就绪"

echo "==> 5/6 续期钩子"
sudo tee /etc/letsencrypt/renewal-hooks/deploy/${NAME}-nginx-reload >/dev/null <<'EOF'
#!/bin/sh
systemctl reload nginx
EOF
sudo chmod 755 /etc/letsencrypt/renewal-hooks/deploy/${NAME}-nginx-reload

echo "==> 6/6 验证"
sleep 1
CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 10 "https://${DOMAIN}/healthz")"
[ "${CODE}" = "200" ] || { echo "https://${DOMAIN}/healthz 返回 ${CODE}" >&2; exit 1; }
echo "完成：https://${DOMAIN}  （管理 token：hub/admin.token，Codex token：hub/codex-token）"
