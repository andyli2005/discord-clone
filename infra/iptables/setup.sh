#!/bin/bash
# Apply firewall rules for CSE356-Discord server.
# Run this once on a fresh VM after Docker is installed.
# Docker manages its own chains (DOCKER, DOCKER-FORWARD, etc.) — do not touch those here.
# Rules are persisted via iptables-persistent (netfilter-persistent).
# IMPORTANT: Rules are inserted with -I (prepend), so the LAST -I ends up at the TOP.
# Insert trusted exemptions LAST so they land at the top and are evaluated first.
set -e

# ── Banned IPs (known attackers) ──────────────────────────────────────────────
iptables -I INPUT -s 45.55.213.87   -j DROP   # HTTP flood attacker
iptables -I INPUT -s 130.245.188.81 -j DROP   # SSH brute-force attacker
iptables -I INPUT -s 64.227.189.170 -j DROP
iptables -I INPUT -s 192.222.50.9   -j DROP
iptables -I INPUT -s 192.222.51.41  -j DROP
iptables -I INPUT -s 146.190.212.249 -j DROP

# ── SSH rate limiting (stops brute-force) ────────────────────────────────────
# Max 5 new SSH connections per minute per IP
iptables -I INPUT -p tcp --dport 22 -m state --state NEW \
  -m hashlimit --hashlimit-name ssh_limit \
  --hashlimit-above 5/min --hashlimit-burst 5 --hashlimit-mode srcip \
  -j DROP

# ── HTTPS rate limiting ───────────────────────────────────────────────────────
# Max 50 concurrent connections per external IP
iptables -I INPUT -p tcp --dport 443 \
  -m connlimit --connlimit-above 50 --connlimit-mask 32 \
  -j REJECT --reject-with tcp-reset

# Max 30 new connections/sec per external IP (burst 60)
iptables -I INPUT -p tcp --dport 443 -m state --state NEW \
  -m hashlimit --hashlimit-name https_new \
  --hashlimit-above 30/sec --hashlimit-burst 60 --hashlimit-mode srcip \
  -j DROP

# ── HTTP rate limiting ────────────────────────────────────────────────────────
# Max 20 concurrent connections per IP (HTTP just redirects to HTTPS)
iptables -I INPUT -p tcp --dport 80 \
  -m connlimit --connlimit-above 20 --connlimit-mask 32 \
  -j REJECT --reject-with tcp-reset

# ── Trusted exemptions (inserted last = evaluated first) ─────────────────────
# These MUST come after all DROP/REJECT rules above so they land at the top.
# CAUTION: 130.245.0.0/16 is broad — it covers compromised Stony Brook hosts
# that have done SSH brute-force (e.g. 130.245.188.81). DROP those AFTER the
# ACCEPT below so the explicit DROP at position 1 still wins.
iptables -I INPUT 1 -s 10.0.0.0/8     -j ACCEPT  # internal grader nodes
iptables -I INPUT 1 -s 129.49.101.14  -j ACCEPT  # Stony Brook reference client
iptables -I INPUT 1 -s 130.245.0.0/16 -j ACCEPT  # Stony Brook grader/infra

# ── Drops that must override the /16 ACCEPT above ─────────────────────────────
# These are inserted at position 1 (top), beating the broad ACCEPT.
iptables -I INPUT 1 -s 130.245.188.81 -j DROP   # SSH brute-force from SBU subnet
iptables -I INPUT 1 -s 87.251.64.144  -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 87.251.64.149  -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 87.251.64.145  -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 221.159.21.170 -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 2.27.4.125     -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 193.32.162.145 -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 193.32.162.151 -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 103.186.101.237 -j DROP  # SSH brute-force
iptables -I INPUT 1 -s 144.31.152.46  -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 61.153.184.151 -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 45.148.10.121  -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 2.57.122.238   -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 2.57.121.112   -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 2.57.121.25    -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 80.66.66.70    -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 142.248.80.104 -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 213.209.159.159 -j DROP  # SSH brute-force
iptables -I INPUT 1 -s 80.94.92.182   -j DROP   # SSH brute-force
iptables -I INPUT 1 -s 80.94.92.184   -j DROP   # SSH brute-force

# ── Tor exit / botnet CIDR block (ipset) ─────────────────────────────────────
# A botnet on 2026-05-08 used ~290 Tor exit nodes to flood community-join and
# message endpoints. Per-IP rate limits don't help against distributed traffic;
# block the well-known Tor exit ranges wholesale. ipset uses a hash table so
# matching is O(1) regardless of set size.
apt-get install -y ipset ipset-persistent 2>/dev/null || true
ipset create tor-nets hash:net family inet maxelem 65536 -exist
for net in \
  192.42.116.0/24 185.220.100.0/22 109.70.100.0/24 171.25.193.0/24 \
  45.84.107.0/24 23.129.64.0/24 192.159.99.0/24 107.189.0.0/18 \
  38.135.24.0/22 185.243.218.0/24 45.66.35.0/24 45.141.215.0/24 \
  45.138.16.0/24 193.189.100.0/24 194.26.192.0/24 23.191.200.0/24 \
  124.198.131.0/24 124.198.132.0/24 185.129.61.0/24 104.244.72.0/22 \
  178.20.55.0/24 45.80.158.0/24 45.154.98.0/24 45.13.225.0/24 \
  192.121.44.0/24 192.109.200.0/24 198.96.155.0/24 2.58.56.0/24 \
  5.255.101.0/24 23.137.251.0/24 23.155.8.0/24 31.133.0.0/24 \
  38.135.25.0/24 45.148.10.0/24 64.190.76.0/24 80.94.92.0/24 \
  84.19.182.0/24 87.118.122.0/24 88.80.26.0/24 94.230.208.0/24 \
  95.128.43.0/24 146.59.231.0/24 172.232.211.0/24 172.234.105.0/24 \
  178.218.144.0/24 185.100.87.0/24 185.170.114.0/24 185.181.61.0/24 \
  185.225.69.0/24 185.231.33.0/24 185.235.146.0/24 185.241.208.0/24 \
  185.244.192.0/24 185.246.188.0/24 185.247.184.0/24 185.67.82.0/24 \
  188.68.49.0/24 192.76.153.0/24 193.200.229.0/24 193.26.115.0/24 \
  194.15.36.0/24 194.15.113.0/24 194.163.136.0/24 203.55.81.0/24 \
  204.137.14.0/24 205.185.113.0/24 206.166.251.0/24 212.69.167.0/24 \
  212.86.125.0/23 212.95.50.0/24 216.239.90.0/24 45.134.225.0/24 \
  45.83.104.0/24 45.94.31.0/24 54.36.108.0/24 62.50.145.0/24 \
  80.67.167.0/24 82.153.138.0/24 83.97.20.0/24 84.212.130.0/24 \
  85.137.57.0/24 109.237.27.0/24 125.212.241.0/24 192.108.48.0/24 \
  195.176.3.0/24 2.56.10.0/24
do ipset add tor-nets "$net" -exist; done
iptables -I INPUT -m set --match-set tor-nets src -j DROP

# ── Default-deny on tcp/443 ──────────────────────────────────────────────────
# Append (not insert) so it sits below the trusted ACCEPTs at the top of the
# chain. Anything not from grader (130.245.0.0/16), reference client
# (129.49.101.14), internal (10.0.0.0/8), or admin SSH ($ADMIN_IP) is dropped.
# Set ADMIN_IP env var before running this script to whitelist your home IP.
ADMIN_IP="${ADMIN_IP:-}"
iptables -A INPUT -p tcp --dport 443 -s 130.245.0.0/16 -j ACCEPT
iptables -A INPUT -p tcp --dport 443 -s 129.49.101.14  -j ACCEPT
iptables -A INPUT -p tcp --dport 443 -s 10.0.0.0/8     -j ACCEPT
[ -n "$ADMIN_IP" ] && iptables -A INPUT -p tcp --dport 443 -s "$ADMIN_IP" -j ACCEPT
iptables -A INPUT -p tcp --dport 443 -j DROP

# ── Persist rules ─────────────────────────────────────────────────────────────
apt-get install -y iptables-persistent 2>/dev/null || true
mkdir -p /etc/iptables
iptables-save > /etc/iptables/rules.v4
ipset save > /etc/iptables/ipsets
systemctl enable netfilter-persistent 2>/dev/null || true

echo "Firewall rules applied and persisted."
