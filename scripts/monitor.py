#!/usr/bin/env python3
"""
Checks jada outage status and leaderboard rankings.
- Emails if in outage.
- Emails if any team's leaderboard position changed since last run (with full chart).
On first run, installs itself as a cron job (every minute).

Usage:
    python3 outage-monitor.py [--group jada]

Exit codes: 0 = in outage, 1 = not in outage, 2 = error
"""

import argparse
import os
import subprocess
import sys
import time
import urllib.request
import urllib.parse
import json
import smtplib
from email.message import EmailMessage

COOKIE = "__Secure-authjs.session-token=eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2Q0JDLUhTNTEyIiwia2lkIjoieV9MOXRjUktRUkM3RmoybFJKU18wRzFUOHlhQTVIUllVaHI0Njc5RWY2R2tuX3pWLS1MQmxIbFdUY2VUejJyS3ZFSzE1NlJZZFRvY0FHVjdoeVpoZGcifQ..Wc4vEwoSeHMlwMRLqKy1tw.sOEUoXVXXg3-fCsl8BXLz7JY2DTusF1RhbJj3yN9bQD6XRi0mCzYYLwpW0oCzB7XfyqA9XTPlEejnm6bvxY-gSdKyLhtnIGahpCvLbgQKBoBH84UUFGrBna2D-JAi7OXJ5-hYvdIPtYDfEaMsi16uoEtdPFhd0KcnwXdZIwVCuk_uVSezXiAbKAWWDfIKev9FofA_Ey2KbzpJ8UwzTW7JRQhPOGZmuMoeFeT4bxbnqqJzYJN7lFq5sMXuurM-vshdY2bSvqVnjROtH2j9sDnyi-DgorOMXjj3Z7kzbB5pyUPlH3Qq5iulWoYv8kX_adiu_VOwkK6GxpalW2Vk0o7ZDVXRZyfK2_oV3g7XRZHmQiyGPq890ruxSGqeDWOImO8BfT8uQa1IK6SK7KgJIPpktD5_IxKDp02W54jKyefIfyZTGS4r2SgARermanqMc81C-KeHT5JT3jOE1FSZwacTg.isOnZPG6NOej1SwtW4RHIQBc25qw-H6ZP1JW-k3hZUs"
BASE = "https://grading.cse356.compas.cs.stonybrook.edu"

GMAIL_USER = "jemallen10@gmail.com"
GMAIL_APP_PASSWORD = "rwgc phmx xzeq lvob"
ALERT_TO = ["jemallen10@gmail.com", "lairdavid1@gmail.com"]

SCRIPT_PATH = os.path.abspath(__file__)
CRON_ENTRY = f"* * * * * {sys.executable} {SCRIPT_PATH}"
STATE_FILE = os.path.join(os.path.dirname(SCRIPT_PATH), ".leaderboard-state.json")
LOAD_STATE_FILE = os.path.join(os.path.dirname(SCRIPT_PATH), ".load-alert-state.json")
RANGE_SECONDS = 2592000

# 5-min load average threshold for email alerts. Cooldown prevents re-alerting more
# often than the cooldown window while load stays above the threshold.
LOAD_THRESHOLD = 24.0
LOAD_COOLDOWN_SECONDS = 600  # 10 minutes


def ensure_cron():
    result = subprocess.run(["crontab", "-l"], capture_output=True, text=True)
    existing = result.stdout if result.returncode == 0 else ""
    if SCRIPT_PATH in existing:
        return
    new_crontab = existing.rstrip("\n") + "\n" + CRON_ENTRY + "\n"
    subprocess.run(["crontab", "-"], input=new_crontab, text=True, check=True)
    print(f"(cron job installed: {CRON_ENTRY})")


def send_email(subject: str, body: str):
    if not GMAIL_APP_PASSWORD:
        print("(email skipped — GMAIL_APP_PASSWORD not set)")
        return
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = GMAIL_USER
    msg["To"] = ", ".join(ALERT_TO)
    msg.set_content(body)
    with smtplib.SMTP_SSL("smtp.gmail.com", 465) as smtp:
        smtp.login(GMAIL_USER, GMAIL_APP_PASSWORD)
        smtp.send_message(msg)
    print(f"(email sent to {', '.join(ALERT_TO)})")


def http_get_json(path: str):
    req = urllib.request.Request(BASE + path, headers={"Cookie": COOKIE})
    return json.loads(urllib.request.urlopen(req, timeout=15).read())


def check_outage(group: str) -> bool:
    now = int(time.time())
    query = f'max(loadgen_outage_seconds{{group="{group}"}}) by (group)'
    path = "/api/leaderboard/vm?" + urllib.parse.urlencode({
        "query": query, "start": now - 90, "end": now, "step": 10,
    })
    data = http_get_json(path)
    results = data["data"]["result"]
    if not results or len(results[0]["values"]) < 2:
        print("outage: ERROR — not enough data")
        return False
    values = [float(v[1]) for v in results[0]["values"]]
    prev, latest = values[0], values[-1]
    delta = latest - prev
    if delta > 0:
        msg = f"YES — in outage (counter rose {prev:.1f}s → {latest:.1f}s, +{delta:.1f}s over 90s window)"
        print(f"outage: {msg}")
        send_email(
            subject=f"[CSE356] {group} is in OUTAGE",
            body=f"{msg}\n\nTotal cumulative outage: {latest:.1f}s\nCheck: {BASE}",
        )
        return True
    print(f"outage: NO — stable at {latest:.1f}s total")
    return False


def check_load():
    try:
        with open("/proc/loadavg") as f:
            parts = f.read().split()
        load_1m = float(parts[0])
    except Exception as e:
        print(f"load: ERROR reading /proc/loadavg — {e}")
        return

    if load_1m <= LOAD_THRESHOLD:
        print(f"load: OK — 1m={load_1m:.2f} (threshold {LOAD_THRESHOLD})")
        return

    # Cooldown check
    last_alert = 0
    if os.path.exists(LOAD_STATE_FILE):
        try:
            with open(LOAD_STATE_FILE) as f:
                last_alert = json.load(f).get("last_alert", 0)
        except Exception:
            pass

    now = int(time.time())
    if now - last_alert < LOAD_COOLDOWN_SECONDS:
        print(f"load: HIGH 1m={load_1m:.2f} — within cooldown, skip email")
        return

    load_5m, load_15m = float(parts[1]), float(parts[2])
    body = (
        f"Load average exceeded {LOAD_THRESHOLD}\n\n"
        f"  1-min:  {load_1m:.2f}  <-- alert trigger\n"
        f"  5-min:  {load_5m:.2f}\n"
        f"  15-min: {load_15m:.2f}\n"
    )
    print(f"load: HIGH 5m={load_5m:.2f} — sending email")
    send_email(subject=f"[CSE356] jada load avg high (1m={load_1m:.1f})", body=body)
    try:
        with open(LOAD_STATE_FILE, "w") as f:
            json.dump({"last_alert": now}, f)
    except Exception as e:
        print(f"load: WARN failed to save state — {e}")


def compute_rankings():
    data = http_get_json("/api/leaderboard/rankings?range=30d&step=1m")
    groups = data.get("groups", {})
    range_s = data.get("rangeSeconds", RANGE_SECONDS)
    rows = []
    for name, g in groups.items():
        outage = g.get("totalOutageSeconds", 0)
        peak = g.get("peakConnections", 0)
        df = g.get("totalDeliveryFails", 0)
        do = g.get("totalSuccessDeliveries", 0)
        sf = g.get("totalSearchFails", 0)
        s = g.get("totalSearches", 0)
        lf = g.get("totalLoginFails", 0)
        uptime = max(0, min(1, 1 - outage / range_s))
        del_frac = do / (do + df) if (do + df) > 0 else 1
        srch_frac = max(0, (s - sf) / s) if s > 0 else 1
        login_f = 1 / (1 + lf / max(1, peak))
        score = peak * uptime * del_frac * srch_frac * login_f
        rows.append({
            "name": name, "score": score, "peak": peak,
            "uptime": uptime, "del": del_frac, "srch": srch_frac, "login": login_f,
        })
    rows.sort(key=lambda r: -r["score"])
    return rows


def format_chart(rows, highlight: str = "jada") -> str:
    lines = []
    lines.append(f"{'#':<3} {'team':<14} {'score':>8}  {'conn':>6}  {'uptime':>7}  {'del%':>7}  {'srch%':>7}  {'login':>6}")
    lines.append("-" * 80)
    for i, r in enumerate(rows, 1):
        marker = "  <-- us" if r["name"] == highlight else ""
        lines.append(
            f"{i:<3} {r['name']:<14} {r['score']:>8.1f}  {r['peak']:>6}  "
            f"{r['uptime']:>6.1%}  {r['del']:>6.2%}  {r['srch']:>6.2%}  {r['login']:>6.3f}{marker}"
        )
    return "\n".join(lines)


def load_prev_state():
    if not os.path.exists(STATE_FILE):
        return None
    try:
        with open(STATE_FILE) as f:
            return json.load(f)
    except Exception:
        return None


def save_state(rows):
    state = {
        "timestamp": int(time.time()),
        "order": [r["name"] for r in rows],
        "scores": {r["name"]: r["score"] for r in rows},
    }
    with open(STATE_FILE, "w") as f:
        json.dump(state, f)


def check_leaderboard():
    rows = compute_rankings()

    # Guard against transient data resets — skip if any column has the same value for everyone
    for col in ("peak", "uptime", "del", "srch", "login", "score"):
        vals = [r[col] for r in rows]
        if len(set(vals)) == 1:
            print(f"leaderboard: skipping — all teams have {col}={vals[0]} (likely data reset)")
            return

    prev = load_prev_state()
    save_state(rows)

    if prev is None:
        print("leaderboard: first run, state saved")
        return

    new_order = [r["name"] for r in rows]
    old_order = prev.get("order", [])
    if new_order == old_order:
        print("leaderboard: no position changes")
        return

    # Figure out which teams moved
    old_pos = {n: i + 1 for i, n in enumerate(old_order)}
    new_pos = {n: i + 1 for i, n in enumerate(new_order)}
    changes = []
    for name in new_order:
        if name in old_pos and old_pos[name] != new_pos[name]:
            delta = old_pos[name] - new_pos[name]
            arrow = "↑" if delta > 0 else "↓"
            changes.append(f"  {name}: #{old_pos[name]} → #{new_pos[name]} ({arrow}{abs(delta)})")

    summary = "Position changes:\n" + "\n".join(changes) if changes else "Order changed"
    chart = format_chart(rows)
    body = f"{summary}\n\nCurrent standings:\n\n{chart}\n\nCheck: {BASE}"
    print(f"leaderboard: positions changed — emailing")
    for c in changes:
        print(c)
    send_email(subject="[CSE356] Leaderboard position changed", body=body)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--group", default="jada")
    args = parser.parse_args()

    ensure_cron()

    try:
        check_load()
    except Exception as e:
        print(f"load: ERROR — {e}")

    try:
        in_outage = check_outage(args.group)
    except Exception as e:
        print(f"outage: ERROR — {e}")
        in_outage = False

    try:
        pass  # check_leaderboard() disabled
    except Exception as e:
        print(f"leaderboard: ERROR — {e}")

    raise SystemExit(0 if in_outage else 1)


if __name__ == "__main__":
    main()
