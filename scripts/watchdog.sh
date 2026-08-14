#!/bin/bash
# Watchdog — runs every minute via cron, monitors health (log only, no restarts)
# Cron: * * * * * /root/CSE356-Discord/infra/watchdog.sh >> /var/log/discord-watchdog.log 2>&1

NGINX_CONF="/etc/nginx/sites-enabled/jada.conf"
LOG_PREFIX="[watchdog $(date '+%H:%M:%S')]"

# Detect active slot from nginx config
SLOT=$(grep -oP 'unix:/run/discord/app-\K[a-z]+(?=\.sock)' "$NGINX_CONF" 2>/dev/null | head -1)
if [ -z "$SLOT" ]; then
  SLOT="green"
fi
SOCKET_PATH="/run/discord/app-${SLOT}.sock"

# Check DB health
DB_OK=$(docker exec cse356-discord-db-1 pg_isready -U postgres 2>/dev/null || echo "not ready")
if ! echo "$DB_OK" | grep -q "accepting connections"; then
  echo "$LOG_PREFIX DB not accepting connections (manual intervention required)"
fi

# Check app health
HEALTH=$(curl -sf -m 3 --unix-socket "$SOCKET_PATH" http://localhost/health 2>/dev/null || echo "")

if echo "$HEALTH" | grep -q '"ok"'; then
  exit 0
fi

echo "$LOG_PREFIX UNHEALTHY on $SOCKET_PATH (manual intervention required)"
