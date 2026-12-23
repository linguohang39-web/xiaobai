#!/usr/bin/env bash
# 小白 · SQLite 热备份（应用运行中可执行，WAL 安全）
# 用法: bash deploy/backup.sh
# 环境变量: DB_PATH（默认 /opt/xiaobai/data/bot.db）、BACKUP_DIR、KEEP_DAYS（默认 7）
#           BACKUP_REMOTE（可选，rsync 目标如 user@host:/path/，配好免密后异地备份）
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/xiaobai}"
DB_PATH="${DB_PATH:-$APP_DIR/data/bot.db}"
BACKUP_DIR="${BACKUP_DIR:-$APP_DIR/data/backups}"
KEEP_DAYS="${KEEP_DAYS:-7}"

[ -f "$DB_PATH" ] || { echo "[backup] 数据库不存在: $DB_PATH" >&2; exit 1; }
command -v sqlite3 >/dev/null || { echo "[backup] 缺 sqlite3（apt install sqlite3）" >&2; exit 1; }
mkdir -p "$BACKUP_DIR"

TS="$(date +%Y%m%d-%H%M%S)"
OUT="$BACKUP_DIR/bot-$TS.db"

# 在线备份 API：一致性快照，不停服
sqlite3 "$DB_PATH" ".backup '$OUT'"

# 完整性校验，坏了就删掉并报错（别让坏备份顶掉好备份）
CHECK="$(sqlite3 "$OUT" 'PRAGMA integrity_check;')"
if [ "$CHECK" != "ok" ]; then
  echo "[backup] integrity_check 失败: $CHECK，删除 $OUT" >&2
  rm -f "$OUT"
  exit 1
fi
gzip -f "$OUT"
echo "[backup] OK $OUT.gz ($(du -h "$OUT.gz" | cut -f1))"

# 保留最近 KEEP_DAYS 天
find "$BACKUP_DIR" -name 'bot-*.db.gz' -mtime +"$KEEP_DAYS" -delete

# 可选异地同步（BACKUP_REMOTE 形如 user@1.2.3.4:/srv/xiaobai-backups/）
if [ -n "${BACKUP_REMOTE:-}" ]; then
  rsync -az --delete "$BACKUP_DIR/" "$BACKUP_REMOTE"
  echo "[backup] 已同步到 $BACKUP_REMOTE"
fi
