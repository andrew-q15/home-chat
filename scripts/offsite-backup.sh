#!/usr/bin/env bash
# ============ 橘域网异地备份 ============
# 把运行数据打包推到备份目标(默认阿里云 ECS)，本地保留14天滚动。
# 用法:
#   bash scripts/offsite-backup.sh                 # 备份+推送
#   BACKUP_TARGET=user@host:/path bash scripts/offsite-backup.sh
# 建议 crontab(每天 04:30):
#   30 4 * * * cd /home/deploy/home-chat && bash scripts/offsite-backup.sh >> /home/deploy/backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")/.."

DATA_DIR="${DATA_DIR:-.}"
LOCAL_KEEP_DIR="${LOCAL_KEEP_DIR:-backups/offsite}"
KEEP_DAYS=14
# 远端目标(可选): 必须是"另一台机器"才有意义。留空=仅本地滚动包。
# 例如: BACKUP_TARGET=user@另一台主机:/srv/chat-backups/
BACKUP_TARGET="${BACKUP_TARGET:-}"
PREFIX="orange-chat-data"

STAMP=$(date +%Y%m%d-%H%M%S)
mkdir -p "$LOCAL_KEEP_DIR"
TARBALL="$LOCAL_KEEP_DIR/$PREFIX-$STAMP.tar.gz"

# 收集数据文件(存在才打包，跳过超大缓存目录)
FILES=()
for f in data.json state.json lobster.json memory.json money-ledger.json food.json \
         posts.json writings.json market.json board.json bottles.json garden.json \
         auction.json treasury.json quiz.json koi.json fortune.json wall.json \
         wishes.json lists.json links.json sonar.json announcements.json announcement.json \
         stickers.json intel.json intel-members.json bounties.json night-outputs; do
  [ -e "$DATA_DIR/$f" ] && FILES+=("$f")
done
if [ ${#FILES[@]} -eq 0 ]; then echo "[$(date)] 无数据文件可备份"; exit 0; fi

tar -czf "$TARBALL" -C "$DATA_DIR" "${FILES[@]}"
echo "[$(date)] 本地备份 $TARBALL ($(du -h "$TARBALL" | cut -f1))"

# 推送远端(失败不删本地)
if command -v rsync >/dev/null && [ -n "$BACKUP_TARGET" ]; then
  if rsync -az --timeout=60 "$TARBALL" "$BACKUP_TARGET"; then
    echo "[$(date)] 已推送 $BACKUP_TARGET"
    PUSHED=1
  else
    echo "[$(date)] ⚠️ 推送失败(网络/免密未配?)，仅保留本地"; PUSHED=0
  fi
else
  PUSHED=0
fi

# 滚动清理: 本地 N 天；远端同目录用 find 清(推送成功才顺手清远端旧文件)
find "$LOCAL_KEEP_DIR" -name "$PREFIX-*.tar.gz" -mtime +"$KEEP_DAYS" -delete
if [ "${PUSHED:-0}" = "1" ]; then
  ssh -o ConnectTimeout=15 -o BatchMode=yes "${BACKUP_TARGET%%:*}" \
    "find '${BACKUP_TARGET#*:}' -name '$PREFIX-*.tar.gz' -mtime +$KEEP_DAYS -delete" 2>/dev/null || true
fi
echo "[$(date)] 完成"
