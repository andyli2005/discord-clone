#!/bin/bash
# Usage: bash infra/monitor.sh [ssh-host]
# tmux dashboard: top-left=stats, top-right=grading metrics, bottom=error logs
SSH_HOST="${1:-root@130.245.136.250}"

# Upload helper scripts to remote machine
ssh "$SSH_HOST" bash <<'SETUP'
cat > /tmp/monitor-stats.sh <<'EOF'
#!/bin/bash
echo "=== Docker Stats ==="
docker stats --no-stream --format "table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.NetIO}}"
echo ""
echo "=== TCP Connections ==="
ESTAB=$(ss -s | grep -oP 'estab \K[0-9]+')
TIMEWAIT=$(ss -s | grep -oP 'timewait \K[0-9]+')
TCP_EXT=$(ss -tn | grep ':443' | wc -l)
UNIQ=$(ss -tn | grep ':443' | awk '{print $5}' | cut -d: -f1 | sort -u | wc -l)
echo "Established: $ESTAB  Timewait: $TIMEWAIT"
echo "External :443  $TCP_EXT conns ($UNIQ IPs)"
echo ""
echo "=== Status Codes (last 100K requests) ==="
tail -100000 /var/log/nginx/access.log | awk '{print $9}' | sort | uniq -c | sort -rn
echo ""
echo "=== Disk Usage ==="
df -h / | tail -1 | awk '{print "Root: " $3 " used / " $2 " (" $5 " full)"}'
DOCKER=$(du -sh /var/lib/docker 2>/dev/null | awk '{print $1}' | sed 's/K/ KB/;s/M/ MB/;s/G/ GB/')
UPLOADS=$(du -sh /opt/discord/uploads 2>/dev/null | awk '{print $1}' | sed 's/K/ KB/;s/M/ MB/;s/G/ GB/')
PGDATA=$(docker exec cse356-discord-db-1 du -sh /var/lib/postgresql/data 2>/dev/null | awk '{print $1}' | sed 's/K/ KB/;s/M/ MB/;s/G/ GB/')
echo "Docker (images/containers): $DOCKER  |  Postgres data: $PGDATA"
echo "User uploads (avatars/attachments): $UPLOADS"
EOF
chmod +x /tmp/monitor-stats.sh

cat > /tmp/monitor-grading.sh <<'EOF'
#!/bin/bash
LOG=/var/log/nginx/access.log
NOW=$(date +%s)

echo "====== GRADING METRICS ======"

# --- Requests/sec ---
TEN_AGO=$(date -d "@$((NOW-10))" '+%d/%b/%Y:%H:%M:%S' 2>/dev/null)
RECENT=$(tail -2000 "$LOG" | awk -v t="$TEN_AGO" '{ts=substr($4,2); if(ts>=t) c++} END{print c+0}')
RPS=$(echo "$RECENT / 10" | bc)
echo "Requests/sec:  $RPS r/s (10s avg)"

# Peak rate (max requests in any 1s window, last 60s)
SIXTY_AGO=$(date -d "@$((NOW-60))" '+%d/%b/%Y:%H:%M:%S' 2>/dev/null)
PEAK=$(tail -5000 "$LOG" | awk -v t="$SIXTY_AGO" '{ts=substr($4,2); if(ts>=t) print substr($4,2,20)}' | sort | uniq -c | sort -rn | head -1 | awk '{print $1}')
echo "Peak rate:     ${PEAK:-0} r/s (60s window)"
echo ""

# --- Latency (requires timed log format) ---
# Last field is $request_time in seconds from nginx timed format
LATENCY=$(tail -500 "$LOG" | grep -v '/socket.io/' | tail -200 | awk '{match($0,/ ([0-9]+\.[0-9]+) [0-9]{10,}\./,a); rt=a[1]+0; if(rt>0){a2[++n]=rt*1000; sum+=rt*1000}} END{
  if(n==0){print "waiting for data..."; exit}
  avg=sum/n
  asort(a2)
  p95=a2[int(n*0.95)+1]
  printf "avg=%.0fms  p95=%.0fms\n", avg, p95
}')
echo "Latency:       $LATENCY"
echo ""

# --- Slowest endpoints (last 100K API reqs, avg ms, min 5 hits) ---
echo "Slowest endpoints (avg ms, last 100K reqs):"
tail -100000 "$LOG" | grep '/api/' | grep -v '/socket.io/' | awk '{
  match($0, / ([0-9]+\.[0-9]+) [0-9]{10,}\./, a)
  rt = a[1] + 0
  if (rt == 0) next
  path = $7
  sub(/\?.*/, "", path)
  gsub(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, ":id", path)
  method = substr($6, 2)
  key = method " " path
  cnt[key]++
  sum[key] += rt * 1000
} END {
  for (k in cnt) {
    if (cnt[k] >= 5)
      printf "%6.0f ms  %-45s (%d)\n", sum[k]/cnt[k], k, cnt[k]
  }
}' | sort -rn | head -12
echo ""

SOCK=$(grep -oP 'unix:\K/[^;]+' /etc/nginx/sites-enabled/jada.conf | head -1)
STATS=$(curl -sf --unix-socket "$SOCK" http://localhost/stats 2>/dev/null)
WS=$(echo "$STATS" | grep -oP '"websockets":\K[0-9]+')
AUTH=$(echo "$STATS" | grep -oP '"authenticatedUsers":\K[0-9]+')
TWO_AGO=$(date -d "@$((NOW-120))" '+%d/%b/%Y:%H:%M:%S' 2>/dev/null)
ACTIVE_USERS=$(tail -10000 "$LOG" | awk -v t="$TWO_AGO" '{ts=substr($4,2); if(ts>=t){u=$NF; gsub(/"/, "", u); if(u!="-" && u!="") seen[u]++}} END{print length(seen)}')
echo "WebSockets:    ${WS:-?} connected"
echo "Auth users:    ${AUTH:-?} online"
echo "Active users:  $ACTIVE_USERS (2min window)"
echo ""


# --- Delivery Fails + Latency ---
MSG_OK=$(tail -5000 "$LOG" | grep '/messages' | awk '{s=$9} s==201{c++} END{print c+0}')
MSG_FAIL=$(tail -5000 "$LOG" | grep '/messages' | awk '{s=$9} s>=500{c++} END{print c+0}')
MSG_403=$(tail -5000 "$LOG" | grep '/messages' | awk '{s=$9} s==403{c++} END{print c+0}')
DELIVERY_STATS=$(tail -5000 "$LOG" | grep 'POST.*messages' | awk -v t="$TEN_AGO" '{
  match($0, / ([0-9]+\.[0-9]+) [0-9]{10,}\./, a); rt=a[1]+0
  ts=substr($4,2); ok=($9==201); fail=($9>=400)
  if(rt>0){arr[++n]=rt*1000; sum+=rt*1000}
  if(ts>=t){ if(ok) rok++; else rfail++ }
} END{
  asort(arr); avg=(n>0)?sum/n:0; p95=(n>0)?arr[int(n*0.95)+1]:0
  printf "avg=%.0fms  p95=%.0fms  %.1f ok/s  %.1f fail/s\n", avg, p95, rok/10, rfail/10
}')
echo "Delivery (last 5K reqs):"
echo "  Sent:        $MSG_OK"
echo "  Server err:  $MSG_FAIL (5xx)"
echo "  Wrong endpt: $MSG_403 (bot probing)"
echo "  $DELIVERY_STATS"
echo ""

# --- Search Latency + Rate ---
SEARCH_STATS=$(tail -5000 "$LOG" | grep -E '/search(\?|$)' | awk -v t="$TEN_AGO" '{
  match($0, / ([0-9]+\.[0-9]+) [0-9]{10,}\./, a); rt=a[1]+0
  ts=substr($4,2); ok=($9>=200 && $9<300); fail=($9>=400)
  if(rt>0){arr[++n]=rt*1000; sum+=rt*1000}
  if(ts>=t){ if(ok) rok++; else rfail++ }
} END{
  asort(arr); avg=(n>0)?sum/n:0; p95=(n>0)?arr[int(n*0.95)+1]:0
  printf "avg=%.0fms  p95=%.0fms  %.1f ok/s  %.1f fail/s\n", avg, p95, rok/10, rfail/10
}')
echo "Search (last 5K reqs):"
echo "  $SEARCH_STATS"
echo ""

# --- Outage ---
HEALTH=$(curl -sf -o /dev/null -w '%{http_code}' --unix-socket "$SOCK" http://localhost/health 2>/dev/null)
APP_CONTAINER=$(docker ps --filter "name=cse356-discord-app-" --format '{{.Names}}' | head -1)
UPTIME=$(docker inspect --format='{{.State.StartedAt}}' "$APP_CONTAINER" 2>/dev/null | xargs -I{} date -d {} +%s 2>/dev/null)
if [ -n "$UPTIME" ]; then
  SECS=$((NOW - UPTIME))
  HOURS=$((SECS / 3600))
  MINS=$(( (SECS % 3600) / 60 ))
  echo "Health:        $HEALTH"
  echo "Uptime:        ${HOURS}h ${MINS}m"
else
  echo "Health:        $HEALTH"
fi
EOF
chmod +x /tmp/monitor-grading.sh

cat > /tmp/monitor-errors.sh <<'EOF'
#!/bin/bash
tail -f /var/log/nginx/access.log | awk '{
  # Extract status code (field 9)
  split($0, a, " "); status=a[9]+0
  if (status >= 400) print $0
}'
EOF
chmod +x /tmp/monitor-errors.sh
SETUP

# Create session if it doesn't exist, then attach (supports multiple simultaneous users)
ssh -t "$SSH_HOST" '
tmux has-session -t monitor 2>/dev/null || {
  tmux new-session -d -s monitor "watch -t -n1 /tmp/monitor-stats.sh"
  tmux split-window -v -t monitor -l 10% /tmp/monitor-errors.sh
  tmux split-window -h -t monitor:0.0 -l 50% "watch -t -n1 /tmp/monitor-grading.sh"
  tmux select-pane -t monitor:0.2
  tmux set mouse on
}
tmux attach -t monitor'
