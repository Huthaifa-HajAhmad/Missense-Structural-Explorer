#!/usr/bin/env bash
# ==============================================================================
# backup-sqlite.sh — Safe Live SQLite Backup for Missense-Structural-Explorer
# Performs an atomic, non-blocking online backup of analyses.sqlite, accounts.sqlite, and shared_state.sqlite
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${SCRIPT_DIR}/../data"
BACKUP_DIR="${SCRIPT_DIR}/../backups"
TIMESTAMP="$(date +'%Y%m%d_%H%M%S')"

mkdir -p "${BACKUP_DIR}"
# A run that was killed leaves half-written *.tmp files; none of them is a usable backup.
rm -f "${BACKUP_DIR}"/*.tmp

echo "[$(date +'%Y-%m-%d %H:%M:%S')] Starting SQLite backup..."

# 1. Back up the analysis provenance, account, and shared state (job history, learned run times) databases.
#    accounts.sqlite holds the team's logins (scrypt hashes only, never passwords); losing it means
#    re-inviting everyone, so each database uses the same online .backup.
for DB_NAME in analyses accounts shared_state; do
    if [ -f "${DATA_DIR}/${DB_NAME}.sqlite" ]; then
        TARGET_BACKUP="${BACKUP_DIR}/${DB_NAME}_${TIMESTAMP}.sqlite"
        # The .gz name appears only after compression finished (mv within one folder is atomic).
        sqlite3 "${DATA_DIR}/${DB_NAME}.sqlite" ".backup '${TARGET_BACKUP}.tmp'"
        gzip -c "${TARGET_BACKUP}.tmp" > "${TARGET_BACKUP}.gz.tmp"
        rm -f "${TARGET_BACKUP}.tmp"
        mv "${TARGET_BACKUP}.gz.tmp" "${TARGET_BACKUP}.gz"
        echo "[$(date +'%Y-%m-%d %H:%M:%S')] Backup complete: ${TARGET_BACKUP}.gz"
    fi
done

# 2. Rotate local backups: keep only backups from the last 14 days
find "${BACKUP_DIR}" -type f \( -name "analyses_*.sqlite.gz" -o -name "accounts_*.sqlite.gz" -o -name "shared_state_*.sqlite.gz" \) -mtime +14 -delete
echo "[$(date +'%Y-%m-%d %H:%M:%S')] Old local backups rotated successfully (14-day retention)."

# 3. Offsite copy to Cloudflare R2 (10GB Free Tier, Zero Egress) via rclone.
#    Use copy (not sync) so an emptied or deleted local folder cannot delete offsite copies,
#    then prune only these backup file name patterns older than 30 days.
R2_REMOTE="${R2_REMOTE:-r2:missense-resolve-backups}"
if command -v rclone &> /dev/null && rclone listremotes | grep -q "^${R2_REMOTE%%:*}:"; then
    echo "[$(date +'%Y-%m-%d %H:%M:%S')] Copying backups to offsite Cloudflare R2 bucket (${R2_REMOTE})..."
    rclone copy "${BACKUP_DIR}/" "${R2_REMOTE}" --transfers 4 --fast-list --include "*_*.sqlite.gz"
    echo "[$(date +'%Y-%m-%d %H:%M:%S')] Pruning offsite backups older than 30 days..."
    rclone delete "${R2_REMOTE}" --min-age 30d \
        --include "analyses_*.sqlite.gz" \
        --include "accounts_*.sqlite.gz" \
        --include "shared_state_*.sqlite.gz"
    echo "[$(date +'%Y-%m-%d %H:%M:%S')] Offsite Cloudflare R2 backup copy and retention complete."
else
    echo "[$(date +'%Y-%m-%d %H:%M:%S')] Offsite backup skipped (rclone remote '${R2_REMOTE}' not configured). Local backup preserved."
fi
