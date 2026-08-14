#!/bin/bash
set -o pipefail

BACKUP_DIR="/opt/discord/backups"
DB_CONTAINER="cse356-discord-db-1"
KEEP_DAYS=3
MIN_SIZE_BYTES=104857600  # 100MB — a real backup should be much larger; smaller means failure

mkdir -p "$BACKUP_DIR"

FILENAME="$BACKUP_DIR/pg_dump_$(date +%Y%m%d_%H%M%S).sql.gz"

docker exec "$DB_CONTAINER" pg_dump -U postgres cse356_discord | gzip > "$FILENAME"
PIPE_STATUS=$?

ACTUAL_SIZE=$(stat -c%s "$FILENAME" 2>/dev/null || echo 0)

if [ $PIPE_STATUS -eq 0 ] && [ "$ACTUAL_SIZE" -ge "$MIN_SIZE_BYTES" ]; then
  echo "[backup] $(date): Success: $FILENAME ($(du -h "$FILENAME" | cut -f1))"
else
  echo "[backup] $(date): FAILED — pipe_exit=$PIPE_STATUS size=$ACTUAL_SIZE bytes" >&2
  rm -f "$FILENAME"
  exit 1
fi

find "$BACKUP_DIR" -name "pg_dump_*.sql.gz" -mtime +$KEEP_DAYS -delete
