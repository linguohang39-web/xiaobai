#!/usr/bin/env bash
# 小白 · 记忆陪伴 —— 阿里云 ECS 服务器初始化（Ubuntu 22.04/24.04 或 Debian 12）
#
# 用法（在服务器上以 root 运行）：
#   DOMAIN=xiaobai.example.com bash deploy/server-setup.sh
#   TRIAL=1 bash deploy/server-setup.sh   # 免费试用机 IP-only（无域名/无备案，见 TRIAL_IP_ONLY.md）
#   # DOMAIN 可先不填：bash deploy/server-setup.sh（nginx 先用 IP/默认站点，备案后重跑带域名）
#
# 做什么：装 Node 20 / nginx / certbot / sqlite3 / 编译工具 → 建 xiaobai 系统用户
#         → 准备 /opt/xiaobai 目录 → 装 systemd unit（xiaobai + 每日备份 timer）
#         → 写 nginx 站点（仅 HTTP，HTTPS 在备案+域名解析后用 certbot 开）
#         → logrotate → 防火墙放行 22/80/443（ufw 存在时）
# 不做什么：不写任何真实 Key、不自动申请证书、不启动应用（.env 配好后手动 systemctl start）。
# 幂等：可重复运行，已有 .env / 数据不会被覆盖。
set -euo pipefail

DOMAIN="${DOMAIN:-}"
TRIAL="${TRIAL:-0}"
APP_DIR="${APP_DIR:-/opt/xiaobai}"
APP_USER="${APP_USER:-xiaobai}"
NODE_MAJOR="${NODE_MAJOR:-20}"

log() { echo "[setup] $*"; }
[ "$(id -u)" = "0" ] || { echo "请以 root 运行（sudo bash deploy/server-setup.sh）" >&2; exit 1; }
command -v apt-get >/dev/null || { echo "仅支持 apt 系（Ubuntu/Debian）" >&2; exit 1; }

# ── 1. 基础包 ────────────────────────────────────────────────────────────────
log "apt update + 基础包"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates gnupg git nginx certbot python3-certbot-nginx \
  sqlite3 build-essential python3 rsync ufw logrotate

# ── 2. Node 20（NodeSource）──────────────────────────────────────────────────
if ! command -v node >/dev/null || [ "$(node -v | sed 's/v\([0-9]*\).*/\1/')" -lt "$NODE_MAJOR" ]; then
  log "安装 Node ${NODE_MAJOR}（NodeSource）"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
fi
log "node $(node -v) / npm $(npm -v)"

# ── 3. 应用用户与目录 ────────────────────────────────────────────────────────
if ! id "$APP_USER" >/dev/null 2>&1; then
  useradd -r -m -d "$APP_DIR" -s /usr/sbin/nologin "$APP_USER"
  log "已建系统用户 $APP_USER"
fi
mkdir -p "$APP_DIR" "$APP_DIR/data" "$APP_DIR/data/backups" "$APP_DIR/logs"
# 代码应已上传到 $APP_DIR（rsync/scp，见 DEPLOY_ALIYUN.md）；这里只修权限
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
chmod 750 "$APP_DIR"

# ── 4. .env 骨架（不存在才写，绝不覆盖）─────────────────────────────────────
if [ ! -f "$APP_DIR/.env" ]; then
  cat > "$APP_DIR/.env" <<'EOF'
# 小白生产配置 —— 填好带 TODO 的行后: systemctl start xiaobai
NODE_ENV=production
API_PORT=3000
APP_NAME=小白 · 记忆陪伴
DEFAULT_COMPANION_NAME=小白
# TODO 备案+域名就绪后改成 https://你的域名（无尾斜杠）
APP_URL=http://127.0.0.1:3000
TRUST_PROXY=1
SINGLE_USER=false
DB_PATH=/opt/xiaobai/data/bot.db
ANTI_ADDICTION_GUARD=1
INNER_OS_MODE=selective
# 回复速度（实测调优值）
COALESCE_WINDOW_MS=2500
COALESCE_MAX_WAIT_MS=8000
REPLY_DELAY_MIN_MS=600
REPLY_DELAY_MAX_MS=3500
REPLY_DELAY_PER_CHAR_MS=50
# 城市坐标（示例：福州，按部署地修改）
PHOTO_CITY_LAT=26.08
PHOTO_CITY_LON=119.30
# ── 大模型：服务器直连 OpenAI 兼容端点（见 DEPLOY_ALIYUN.md「模型 API 怎么接」）──
CHAT_PROVIDER=openai-compatible
OPENAI_COMPATIBLE_BASE_URL=https://api.example.com/v1
OPENAI_COMPATIBLE_MODEL=your-model-name
# TODO 部署者本人在服务器上填模型 API 令牌（不要发聊天、不要进 git）
OPENAI_COMPATIBLE_API_KEY=
# 向量记忆（可选但推荐）：智谱开放平台 Key
EMBEDDING_PROVIDER=zhipu
ZHIPU_API_KEY=
# 邮件：接真实 SMTP 前保持 dev_stdout（验证码打日志，仅内测）；生产必须换掉
EMAIL_MODE=dev_stdout
EOF
  chown "$APP_USER:$APP_USER" "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  log "已写 .env 骨架（chmod 600），记得填 TODO"
else
  chmod 600 "$APP_DIR/.env"
  log ".env 已存在，保留不覆盖（已确保 chmod 600）"
fi

# ── 5. systemd units ─────────────────────────────────────────────────────────
NODE_BIN="$(command -v node)"
cat > /etc/systemd/system/xiaobai.service <<EOF
[Unit]
Description=Xiaobai · 记忆陪伴 (WeChat AI companion)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
Group=$APP_USER
WorkingDirectory=$APP_DIR
ExecStart=$NODE_BIN index.mjs
EnvironmentFile=$APP_DIR/.env
Environment=NODE_ENV=production
Restart=on-failure
RestartSec=5s
LimitNOFILE=65535
# 2核2G 机器防 OOM 拖垮整机（按需调）
MemoryMax=1400M
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$APP_DIR/data $APP_DIR/logs $APP_DIR/public/avatars

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/xiaobai-backup.service <<EOF
[Unit]
Description=Xiaobai SQLite backup
After=network.target

[Service]
Type=oneshot
User=$APP_USER
Group=$APP_USER
WorkingDirectory=$APP_DIR
ExecStart=/bin/bash $APP_DIR/deploy/backup.sh
EOF

cat > /etc/systemd/system/xiaobai-backup.timer <<'EOF'
[Unit]
Description=Daily Xiaobai backup (04:10)

[Timer]
OnCalendar=*-*-* 04:10:00
Persistent=true
RandomizedDelaySec=300

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable xiaobai.service xiaobai-backup.timer
log "systemd unit 已装并 enable（应用未启动，.env 填好后 systemctl start xiaobai）"

# ── 6. nginx 站点（先 HTTP；备案后 certbot 开 HTTPS）────────────────────────
SERVER_NAME="${DOMAIN:-_}"
DEFAULT_SERVER=""; [ "$TRIAL" = "1" ] && [ -z "$DOMAIN" ] && DEFAULT_SERVER=" default_server"
cat > /etc/nginx/sites-available/xiaobai <<EOF
# 小白 · nginx 反代（server-setup.sh 生成，域名: $SERVER_NAME）
# 备案通过 + 域名解析到本机后执行: certbot --nginx -d $SERVER_NAME
server {
    listen 80$DEFAULT_SERVER;
    listen [::]:80$DEFAULT_SERVER;
    server_name $SERVER_NAME;

    client_max_body_size 25m;

    location /.well-known/acme-challenge/ { root /var/www/html; }

    location / {
        proxy_pass         http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header   Host              \$host;
        proxy_set_header   X-Real-IP         \$remote_addr;
        proxy_set_header   X-Forwarded-For   \$proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto \$scheme;
        # iLink 长轮询 / 慢生成
        proxy_read_timeout  90s;
        proxy_send_timeout  90s;
        proxy_connect_timeout 10s;
    }

    location = /api/health {
        proxy_pass http://127.0.0.1:3000;
        add_header Cache-Control "no-store" always;
    }
}
EOF
ln -sf /etc/nginx/sites-available/xiaobai /etc/nginx/sites-enabled/xiaobai
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable --now nginx
systemctl reload nginx
log "nginx 已配置（server_name=$SERVER_NAME，仅 HTTP）"

# ── 7. 日志轮转 ──────────────────────────────────────────────────────────────
cat > /etc/logrotate.d/xiaobai <<EOF
$APP_DIR/logs/*.log $APP_DIR/data/*.log {
    daily
    rotate 14
    compress
    missingok
    notifempty
    copytruncate
    su $APP_USER $APP_USER
}
EOF

# ── 8. 防火墙（与阿里云安全组双保险；只放行 22/80/443）─────────────────────
if command -v ufw >/dev/null; then
  ufw allow 22/tcp  >/dev/null
  ufw allow 80/tcp  >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw --force enable >/dev/null
  log "ufw 已启用：仅 22/80/443（3000/3010 不对外）"
fi

log "完成。下一步见 deploy/DEPLOY_ALIYUN.md：上传代码 → npm ci → 填 .env → systemctl start xiaobai"
