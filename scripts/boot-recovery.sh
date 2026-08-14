#!/bin/bash
# Boot recovery — ensures all services come up in the right order after a reboot.
# Installed as a systemd service: discord-boot-recovery.service
# Runs once at boot, after Docker is ready.

set -e

APP_DIR="/root/CSE356-Discord"
SOCK_DIR="/run/discord"
NGINX_CONF="/etc/nginx/sites-enabled/jada.conf"
LOG_PREFIX="[boot-recovery]"

log() { echo "$LOG_PREFIX $(date '+%Y-%m-%d %H:%M:%S') $*"; }

mkdir -p "$SOCK_DIR"

# ── Step 1: Ensure compose services (DB, monitoring) are up ──
log "Starting compose services (db, grafana, loki, alloy)..."
cd "$APP_DIR"
docker compose up -d db grafana loki alloy

# ── Step 2: Wait for DB to be healthy ──
log "Waiting for DB..."
for i in $(seq 1 60); do
  if docker exec cse356-discord-db-1 pg_isready -U postgres 2>/dev/null | grep -q "accepting connections"; then
    log "DB is healthy."
    break
  fi
  if [ "$i" -eq 60 ]; then
    log "ERROR: DB not healthy after 120s. Giving up."
    exit 1
  fi
  sleep 2
done

# ── Step 3: Find and ensure the app container is running ──
# Detect which slot nginx is pointing at
CURRENT_SLOT=$(grep -oP 'unix:/run/discord/app-\K[a-z]+(?=\.sock)' "$NGINX_CONF" 2>/dev/null | head -1)
if [ -z "$CURRENT_SLOT" ]; then
  CURRENT_SLOT="green"
  log "Could not detect slot from nginx config, defaulting to green"
fi

CONTAINER="cse356-discord-app-${CURRENT_SLOT}"
SOCK="${SOCK_DIR}/app-${CURRENT_SLOT}.sock"

log "Expected app container: ${CONTAINER} on socket ${SOCK}"

# Docker restart:always should have already started it, but verify
if docker ps --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
  log "App container ${CONTAINER} is running."
else
  log "App container ${CONTAINER} not running. Checking if it exists..."
  if docker ps -a --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
    log "Starting stopped container ${CONTAINER}..."
    docker start "$CONTAINER"
  else
    log "ERROR: Container ${CONTAINER} does not exist. Run release.sh to deploy."
    exit 1
  fi
fi

# ── Step 4: Wait for app health check ──
log "Waiting for app health check on ${SOCK}..."
for i in $(seq 1 60); do
  if curl -sf --max-time 5 --unix-socket "$SOCK" http://localhost/health 2>/dev/null | grep -q '"ok"'; then
    log "App is healthy!"
    break
  fi
  if [ "$i" -eq 60 ]; then
    log "ERROR: App not healthy after 120s."
    exit 1
  fi
  sleep 2
done

# ── Step 5: Ensure nginx is running ──
if [ -s /run/nginx.pid ] && kill -0 "$(cat /run/nginx.pid)" 2>/dev/null; then
  log "Nginx is running, reloading config..."
  nginx -s reload
else
  log "Starting nginx..."
  nginx
fi

log "Boot recovery complete. All services are up."
