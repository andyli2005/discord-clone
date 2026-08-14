#!/bin/bash
set -e

# ─── CSE356-Discord Remote VM Setup ───
# Run this script from your local machine. It SSHes into the VM and sets everything up.
# Usage: bash infra/setup.sh <ssh-host> <domain> <github-token>
# Example: bash infra/setup.sh root@130.245.136.68 jada.cse356.compas.cs.stonybrook.edu ghp_xxxx

SSH_HOST="${1:?Usage: bash infra/setup.sh <ssh-host> <domain> <github-token>}"
DOMAIN="${2:?Usage: bash infra/setup.sh <ssh-host> <domain> <github-token>}"
GITHUB_TOKEN="${3:?Usage: bash infra/setup.sh <ssh-host> <domain> <github-token>}"
REPO_URL="https://${GITHUB_TOKEN}@github.com/AwareErmine/CSE356-Discord.git"
APP_DIR="/root/CSE356-Discord"
ENV_FILE="$(dirname "$0")/../.env"

run() {
  ssh -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 "$SSH_HOST" "$1"
}

echo "=== Step 1: Install Docker, Nginx, Certbot, git ==="
run "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y nginx certbot python3-certbot-nginx git"
run "curl -fsSL https://get.docker.com | sh"
echo "Done."

echo "=== Step 2: Set up 4GB swap file ==="
run "if [ ! -f /swapfile ]; then fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab && echo 'Swap enabled'; else echo 'Swap already exists'; fi"

echo "=== Step 2b: Kernel tuning (sysctl + file descriptors) ==="
run "cat > /etc/sysctl.d/99-discord.conf << 'SYSCTL'
net.core.somaxconn = 65535
net.ipv4.tcp_max_syn_backlog = 65535
net.ipv4.tcp_tw_reuse = 1
net.ipv4.ip_local_port_range = 1024 65535
fs.file-max = 1000000
net.core.netdev_max_backlog = 65535
net.core.rmem_max = 134217728
net.core.wmem_max = 134217728
net.ipv4.tcp_rmem = 4096 87380 134217728
net.ipv4.tcp_wmem = 4096 65536 134217728
net.ipv4.tcp_keepalive_time = 300
net.ipv4.tcp_keepalive_intvl = 30
net.ipv4.tcp_keepalive_probes = 3
vm.swappiness = 10
SYSCTL
sysctl --system"
run "cat > /etc/security/limits.d/99-discord.conf << 'LIMITS'
* soft nofile 1000000
* hard nofile 1000000
LIMITS"

echo "=== Step 3: Get TLS certificate ==="
run "certbot --nginx -d ${DOMAIN} --non-interactive --agree-tos --register-unsafely-without-email"

echo "=== Step 4: Clone repo ==="
run "if [ -d ${APP_DIR} ]; then cd ${APP_DIR} && git remote set-url origin ${REPO_URL} && git pull; else git clone ${REPO_URL} ${APP_DIR}; fi"

echo "=== Step 5: Copy Nginx config ==="
run "cp ${APP_DIR}/infra/nginx/nginx.conf /etc/nginx/nginx.conf"
run "cp ${APP_DIR}/infra/nginx/jada.conf /etc/nginx/sites-available/jada.conf && ln -sf /etc/nginx/sites-available/jada.conf /etc/nginx/sites-enabled/jada.conf && rm -f /etc/nginx/sites-enabled/default && sed -i \"s/jada.cse356.compas.cs.stonybrook.edu/${DOMAIN}/g\" /etc/nginx/sites-available/jada.conf"
run "chmod 755 /root"  # nginx worker (www-data) needs to traverse /root to serve static files
run "nginx -t && systemctl reload nginx"

echo "=== Step 6: Copy .env ==="
if [ -f "$ENV_FILE" ]; then
  scp "$ENV_FILE" "$SSH_HOST:$APP_DIR/.env"
  echo "Copied local .env to VM"
else
  echo "ERROR: No local .env found at $ENV_FILE"
  echo "Create one first, then re-run this script."
  exit 1
fi

echo "=== Step 7: Create uploads directory, socket dir, and backup dir ==="
run "mkdir -p /opt/discord/uploads/avatars /opt/discord/backups /run/discord"
# /run is tmpfs — recreate the socket dir on every boot
run "cat > /etc/tmpfiles.d/discord.conf << 'EOF'
d /run/discord 0755 root root -
EOF"

echo "=== Step 7b: Set up nightly DB backup (4 AM) ==="
run "(crontab -l 2>/dev/null | grep -v backup.sh; echo '0 4 * * * /root/CSE356-Discord/scripts/backup.sh >> /var/log/discord-backup.log 2>&1') | crontab -"

echo "=== Step 7c: Set up watchdog (every minute) ==="
run "chmod +x ${APP_DIR}/scripts/watchdog.sh ${APP_DIR}/scripts/backup.sh"
run "(crontab -l 2>/dev/null | grep -v watchdog.sh; echo '* * * * * /root/CSE356-Discord/scripts/watchdog.sh >> /var/log/discord-watchdog.log 2>&1') | crontab -"

echo "=== Step 8: Build and start containers ==="
run "cd ${APP_DIR} && docker compose up --build -d"

echo "=== Step 9: Wait for app to be healthy ==="
echo "Waiting for app..."
for i in $(seq 1 30); do
  HEALTH=$(run "curl -sf --unix-socket /run/discord/app.sock http://localhost/health 2>/dev/null || echo 'not ready'")
  if echo "$HEALTH" | grep -q '"ok"'; then
    echo "App is healthy."
    break
  fi
  if [ "$i" -eq 30 ]; then
    echo "WARNING: App not healthy after 60s. Check logs with: ssh $SSH_HOST 'cd $APP_DIR && docker compose logs app'"
    exit 1
  fi
  sleep 2
done

echo "=== Step 10: Run migrations ==="
run "cd ${APP_DIR} && docker compose exec app pnpm db:push"

echo "=== Step 11: Verify through HTTPS ==="
HEALTH=$(curl -sf "https://${DOMAIN}/health" 2>/dev/null || echo "failed")
echo "Public health check: $HEALTH"

echo ""
echo "=== Setup complete! ==="
echo "App is live at: https://${DOMAIN}"
echo ""
echo "Remaining manual steps:"
echo "  - Configure firewall via Clanode (ports 22, 80, 443 only)"
echo "  - Verify Certbot auto-renewal: systemctl status certbot.timer"
