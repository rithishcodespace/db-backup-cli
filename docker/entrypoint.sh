#!/bin/bash
set -e

echo "═══════════════════════════════════════════════════════════"
echo "            Starting DBVault Standalone Daemon             "
echo "═══════════════════════════════════════════════════════════"

mkdir -p /app/data /app/backups /app/logs /app/tmp /home/dbvault/.db-backup

DATABASE_FILE="/app/data/backup-meta.db"
if [ ! -f "${DATABASE_FILE}" ] && [ -f "/app/data-template/backup-meta.db" ]; then
  echo "[entrypoint] Initializing metadata database from template..."
  cp /app/data-template/backup-meta.db "${DATABASE_FILE}"
fi

if [ -f "./node_modules/.bin/prisma" ]; then
  DATABASE_URL="file:${DATABASE_FILE}" ./node_modules/.bin/prisma migrate deploy 2>&1 || true
fi

export NODE_ENV="${NODE_ENV:-production}"
export PORT="${PORT:-3000}"
export DATABASE_URL="${DATABASE_URL:-file:${DATABASE_FILE}}"
export BACKUP_PATH="${BACKUP_PATH:-/app/backups}"

echo "[entrypoint] Launching dbvault serve on 0.0.0.0:${PORT} (UID: $(id -u))..."
exec node dist/src/index.js serve --host 0.0.0.0 --port "${PORT}"
