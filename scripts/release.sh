#!/bin/bash
set -e
# Ignore SIGPIPE so a broken tee log pipe doesn't kill the deploy script
trap '' PIPE

# Prevent concurrent deploys — overlapping runs can kill each other's containers
LOCKFILE="/tmp/discord-deploy.lock"
exec 200>"$LOCKFILE"
if ! flock -n 200; then
    echo "ERROR: Another deploy is already running (lockfile: $LOCKFILE). Aborting."
    exit 1
fi

# ─── Zero-Downtime Blue-Green Release ───
# Run this ON the production VM (not locally).
# Usage: bash infra/release.sh
#
# How it works:
# 1. Detects which slot Nginx is currently pointing to (blue or green)
# 2. Builds a new Docker image from latest code
# 3. Starts a new container on the OTHER slot (Unix socket)
# 4. Waits for it to pass health checks
# 5. Switches Nginx to the new container (graceful reload, no dropped connections)
# 6. Stops the old container
#
# If the new container fails health checks, it's removed and nothing changes.

APP_DIR="/root/CSE356-Discord"
NGINX_CONF="/etc/nginx/sites-enabled/jada.conf"
DEPLOY_LOG="/var/log/discord-deploy.log"
SOCK_DIR="/run/discord"

# Capture all output to deploy log for post-mortem analysis
exec > >(tee -a "$DEPLOY_LOG") 2>&1
echo "=== Deploy started at $(date) ==="

cleanup() {
  local exit_code=$?
  if [ $exit_code -ne 0 ]; then
    echo "=== DEPLOY FAILED (exit code $exit_code) at $(date) ===" >&2
  fi
}
trap cleanup EXIT

# Ensure shared socket directory exists
mkdir -p "$SOCK_DIR"

# ── Step 1: Determine current and new slot ──
CURRENT_SLOT=$(grep -oP 'unix:/run/discord/app-\K[a-z]+(?=\.sock)' "$NGINX_CONF" | head -1)
if [ "$CURRENT_SLOT" = "blue" ]; then
  NEW_SLOT=green
else
  NEW_SLOT=blue
fi

CURRENT_SOCK="${SOCK_DIR}/app-${CURRENT_SLOT}.sock"
NEW_SOCK="${SOCK_DIR}/app-${NEW_SLOT}.sock"
NEW_CONTAINER="cse356-discord-app-${NEW_SLOT}"
CURRENT_CONTAINER="cse356-discord-app-${CURRENT_SLOT}"

echo "=== Blue-Green Deploy ==="
echo "Current: ${CURRENT_SLOT} (${CURRENT_SOCK}) → New: ${NEW_SLOT} (${NEW_SOCK})"
echo ""

# ── Step 2: Pull latest code ──
echo "=== Pulling latest code ==="
cd "$APP_DIR"
git config --global --add safe.directory "$APP_DIR"
git fetch origin
git reset --hard origin/main
git clean -fd

# ── Step 3: Build new image ──
echo "=== Building image ==="
docker build -t cse356-discord-app:deploy .

# ── Step 4: Find the Docker network ──
NETWORK=$(docker network ls --filter name=app-network --format '{{.Name}}' | head -1)
if [ -z "$NETWORK" ]; then
  echo "ERROR: app-network not found. Is docker compose running (need db container)?"
  exit 1
fi

# Clean up any leftover container on the new slot
docker rm -f "$NEW_CONTAINER" 2>/dev/null || true
# Remove stale socket file from a previous run on this slot
rm -f "$NEW_SOCK"

# ── Step 5: Start new container ──
echo "=== Starting new container (${NEW_SLOT}) ==="

# Load env vars for DATABASE_URL
set -a
source "$APP_DIR/.env"
set +a

# Resolve DB container IP for --add-host (docker run doesn't get compose DNS aliases)
DB_IP=$(docker inspect cse356-discord-db-1 --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' | head -1)
if [ -z "$DB_IP" ]; then
  echo "ERROR: Could not resolve DB container IP"
  exit 1
fi
echo "DB container IP: $DB_IP"

# Resolve PgBouncer IP for app connections
PGBOUNCER_IP=$(docker inspect cse356-discord-pgbouncer-1 --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' | head -1)
if [ -z "$PGBOUNCER_IP" ]; then
  echo "WARNING: PgBouncer not found, falling back to direct DB connection"
  PGBOUNCER_IP="$DB_IP"
  PGBOUNCER_PORT=5432
else
  PGBOUNCER_PORT=5432
  echo "PgBouncer IP: $PGBOUNCER_IP"
fi

# Ensure redis is running (required for cache:invalidate pub/sub) and resolve its IP.
if ! docker inspect cse356-discord-redis-1 >/dev/null 2>&1 || \
   [ "$(docker inspect -f '{{.State.Running}}' cse356-discord-redis-1 2>/dev/null)" != "true" ]; then
  echo "=== Starting redis ==="
  docker compose -f "$APP_DIR/docker-compose.yml" up -d redis
  # Brief wait for Redis to accept connections (it's near-instant but the healthcheck loop runs every 10s)
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if docker exec cse356-discord-redis-1 redis-cli ping 2>/dev/null | grep -q PONG; then break; fi
    sleep 1
  done
fi
REDIS_IP=$(docker inspect cse356-discord-redis-1 --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' | head -1)
if [ -z "$REDIS_IP" ]; then
  echo "ERROR: Could not resolve redis container IP"
  exit 1
fi
echo "Redis IP: $REDIS_IP"

docker run -d \
  --name "$NEW_CONTAINER" \
  --network "$NETWORK" \
  --add-host "db:${DB_IP}" \
  --add-host "pgbouncer:${PGBOUNCER_IP}" \
  --add-host "redis:${REDIS_IP}" \
  --env-file "$APP_DIR/.env" \
  -e "DATABASE_URL=postgres://${DB_USER:-postgres}:${DB_PASSWORD:-postgres}@pgbouncer:${PGBOUNCER_PORT}/${DB_NAME:-cse356_discord}" \
  -e "REDIS_URL=redis://redis:6379" \
  -e "PORT=8080" \
  -e "SOCKET_PATH=${NEW_SOCK}" \
  -v "$APP_DIR/public:/app/public" \
  -v "/opt/discord/uploads:/app/uploads" \
  -v "${SOCK_DIR}:${SOCK_DIR}" \
  -v "/var/log/burst-profile:/var/log/burst-profile" \
  --ulimit nofile=1000000:1000000 \
  --sysctl net.core.somaxconn=65535 \
  --restart always \
  --log-driver json-file \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  cse356-discord-app:deploy

# ── Step 6: Run DB migrations (before health check so schema exists on startup) ──
echo "=== Running DB migrations ==="
# btree_gin is required for composite GIN indexes in the schema — install before db:push
docker exec cse356-discord-db-1 psql -U postgres -d "${DB_NAME:-cse356_discord}" -c "CREATE EXTENSION IF NOT EXISTS btree_gin" || true
# Wait briefly for the container process to start before running db:push
sleep 3
docker exec "$NEW_CONTAINER" sh -c "cd /app && pnpm db:push --strict"

# ── Step 7: Wait for health check ──
echo "=== Waiting for health check ==="
for i in $(seq 1 60); do
  if curl -sf --max-time 5 --unix-socket "$NEW_SOCK" http://localhost/health > /dev/null 2>&1; then
    echo "New container is healthy!"
    break
  fi
  echo "  attempt $i/60 — not ready yet, retrying in 2s..."
  if [ "$i" -eq 60 ]; then
    echo "ERROR: Health check failed after 120s. Rolling back."
    docker rm -f "$NEW_CONTAINER" || true
    rm -f "$NEW_SOCK"
    echo "Old container still running on slot ${CURRENT_SLOT}. Nothing changed."
    exit 1
  fi
  sleep 2
done

# ── Step 8: Switch Nginx ──
echo "=== Switching Nginx to slot ${NEW_SLOT} ==="
# Save current nginx config for rollback (outside sites-enabled so nginx doesn't pick it up)
cp "$NGINX_CONF" "/tmp/jada.conf.bak"
# Refresh nginx config from repo (picks up any config changes), then set the target slot
cp "${APP_DIR}/infra/nginx/nginx.conf" /etc/nginx/nginx.conf
cp "${APP_DIR}/infra/nginx/jada.conf" "$NGINX_CONF"
sed -i "s|unix:/run/discord/app\.sock|unix:${NEW_SOCK}|g" "$NGINX_CONF"

# Verify nginx config before reloading
if ! nginx -t; then
  echo "ERROR: Nginx config test failed. Rolling back."
  cp "/tmp/jada.conf.bak" "$NGINX_CONF"
  docker rm -f "$NEW_CONTAINER" || true
  rm -f "$NEW_SOCK"
  echo "Old container still running on slot ${CURRENT_SLOT}. Nothing changed."
  exit 1
fi

pkill -HUP -f "nginx: master" 2>/dev/null || nginx 200>&-
# Wait for nginx workers to drain in-flight requests before stopping the old container.
# 15s gives slow HTTP requests time to complete naturally. WebSocket clients will
# still reconnect (unavoidable), but the staggered shutdown in index.ts spreads the burst.
sleep 15

# ── Step 9: Stop old container (drain in-flight requests first) ──
echo "=== Stopping old container (draining up to 60s) ==="
# SIGTERM lets the app finish in-flight requests gracefully
docker stop --timeout 60 "$CURRENT_CONTAINER" 2>/dev/null || true
docker rm -f "$CURRENT_CONTAINER" 2>/dev/null || true
# Also clean up any legacy TCP-port-named containers from before the socket migration
docker rm -f "cse356-discord-app-8080" 2>/dev/null || true
docker rm -f "cse356-discord-app-8081" 2>/dev/null || true
# Stop docker-compose managed app container (first blue-green deploy only)
docker compose -f "$APP_DIR/docker-compose.yml" stop --timeout 60 app 2>/dev/null || true
docker compose -f "$APP_DIR/docker-compose.yml" rm -f app 2>/dev/null || true
# Clean up stale socket files (old slot + legacy pre-migration app.sock)
rm -f "$CURRENT_SOCK"
rm -f "${SOCK_DIR}/app.sock"

chmod +x /root/CSE356-Discord/scripts/watchdog.sh

echo ""
echo "=== Deploy complete! ==="
echo "App running on slot ${NEW_SLOT} (${NEW_SOCK})"

# Post-deploy smoke test
SMOKE=$(curl -sf --max-time 5 --unix-socket "$NEW_SOCK" http://localhost/health 2>/dev/null || echo "failed")
if echo "$SMOKE" | grep -q '"ok"'; then
  echo "Smoke test: PASSED"
else
  echo "WARNING: Smoke test returned unexpected response: $SMOKE"
fi
echo "=== Deploy finished at $(date) ==="
