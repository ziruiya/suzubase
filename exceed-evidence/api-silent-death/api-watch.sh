#!/bin/bash
# api-watch.sh — minimal liveness watchdog for SuzuBase TEST stacks.
#
# Usage: api-watch.sh <pidfile> <port> <api_log> <outdir> [interval_sec]
#
# Polls (a) pid alive, (b) TCP port listening, (c) GET /health == 200.
# While healthy it appends one heartbeat line per interval to
# <outdir>/watch.log. On the first unhealthy poll it snapshots the scene
# into <outdir>/death-<timestamp>/ and exits:
#   meta.txt                 pid/port/last-alive/first-dead timestamps
#   api-log-tail.txt         last 300 lines of the API log
#   ps-node.txt              all node processes at detection time
#   mem.txt                  free -m + load average
#   ss.txt                   all listening sockets
#   journal-fingerprint.txt  journal lines of the last 5 minutes filtered
#                            for kill/pkill/pgrep — the tailscaled SSH
#                            audit log records every command verbatim,
#                            so an external killer leaves its fingerprint
#   dmesg-tail.txt           kernel log tail (OOM / segfault evidence)
#
# Harness-side only; never used by the product. Born from the
# 2026-12-14 API silent-death forensics (three test-stack APIs were
# killed by other lines' over-broad kill commands; in every case the
# API log simply stopped, with no error, no OOM record).
set -u
PIDFILE=$1; PORT=$2; APILOG=$3; OUTDIR=$4; INTERVAL=${5:-5}
mkdir -p "$OUTDIR"
WATCHLOG="$OUTDIR/watch.log"
PID=$(cat "$PIDFILE" 2>/dev/null || echo "")
echo "$(date -Is) watch start pid=$PID port=$PORT log=$APILOG" >> "$WATCHLOG"
LAST_ALIVE=""
while true; do
  NOW=$(date -Is)
  ALIVE=no
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null \
     && ss -ltn "sport = :$PORT" 2>/dev/null | grep -q ":$PORT" \
     && curl -sf -m 3 "http://127.0.0.1:$PORT/health" > /dev/null 2>&1; then
    ALIVE=yes
  fi
  if [ "$ALIVE" = yes ]; then
    LAST_ALIVE=$NOW
    echo "$NOW alive pid=$PID load1=$(cut -d' ' -f1 /proc/loadavg) memAvailMB=$(awk '/MemAvailable/{printf "%d", $2/1024}' /proc/meminfo)" >> "$WATCHLOG"
  else
    DEATHDIR="$OUTDIR/death-$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$DEATHDIR"
    {
      echo "detected_at=$NOW"
      echo "last_alive_at=$LAST_ALIVE"
      echo "pid=$PID port=$PORT api_log=$APILOG"
      echo "pid_alive=$(kill -0 "$PID" 2>/dev/null && echo yes || echo no)"
      echo "port_listening=$(ss -ltn "sport = :$PORT" 2>/dev/null | grep -q ":$PORT" && echo yes || echo no)"
      echo "health=$(curl -s -m 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/health" 2>/dev/null || echo unreachable)"
    } > "$DEATHDIR/meta.txt"
    tail -n 300 "$APILOG" > "$DEATHDIR/api-log-tail.txt" 2>/dev/null || true
    ps -eo pid,ppid,lstart,etime,rss,args | grep -E "node|PID" | grep -v grep > "$DEATHDIR/ps-node.txt" || true
    { free -m; echo; cat /proc/loadavg; } > "$DEATHDIR/mem.txt" || true
    ss -ltnp > "$DEATHDIR/ss.txt" 2>/dev/null || true
    journalctl --since "-5 min" --no-pager 2>/dev/null | grep -E "kill|pkill|pgrep|$PID" > "$DEATHDIR/journal-fingerprint.txt" || true
    dmesg 2>/dev/null | tail -n 50 > "$DEATHDIR/dmesg-tail.txt" || true
    echo "$NOW DEATH DETECTED pid=$PID snapshot=$DEATHDIR" >> "$WATCHLOG"
    exit 0
  fi
  sleep "$INTERVAL"
done
