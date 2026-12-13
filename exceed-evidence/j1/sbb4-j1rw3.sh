#!/bin/bash
# J1 rework narrow browser adjudication: A-M02 (track-a-r2) + DS-4 file.
set -o pipefail
source /root/dev/sbb4-env.sh
export TURNSTILE_SITE_KEY=test-site-key
cd /root/dev/suzubase-xm1s
HASH=$(git rev-parse HEAD)
EV=/root/dev/suzubase-xm1s/exceed-evidence/j1
echo "J1RW3 START candidate=$HASH at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
bash /root/dev/sbb4-stackup.sh 2>&1 | tail -3 || { echo STACKUP FAILED; exit 1; }
bash /root/dev/sbb4-browserup.sh > /root/dev/sbb4-browserup-j1rw3.log 2>&1 &
BUP=$!
for i in $(seq 1 120); do curl -sf http://127.0.0.1:5192/ > /dev/null 2>&1 && break; sleep 1; done
echo "web probe: $(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:5192/)"
DS4=$(grep -rln "DS-4 list designer" test/browser/ | head -1)
echo "DS4 file: $DS4"
{ echo "candidate: $HASH | narrow browser: track-a-r2 + $DS4 | started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"; taskset -c 0-3 nice -n 10 node --test --test-concurrency=1 test/browser/track-a-r2.test.cjs "$DS4"; } > "$EV/rw3-narrow-browser.log" 2>&1
echo "narrow browser exit: $?"
for port in 3020 5192 18777; do
  PID=$(ss -ltnp "sport = :$port" 2>/dev/null | grep -oP "pid=\K[0-9]+" | head -1 || true)
  if [ -n "$PID" ]; then
    CWD=$(readlink "/proc/$PID/cwd" 2>/dev/null || true)
    case "$CWD" in /root/dev/suzubase-xm1s|/root/dev/suzubase-xm1s/*|/root/dev|/tmp) kill "$PID" && echo "port $port pid $PID stopped" ;; *) echo "port $port foreign pid $PID cwd=$CWD left alone" ;; esac
  fi
done
kill $BUP 2>/dev/null
sleep 3
docker rm -f sbb4-pg > /dev/null 2>&1 && echo "sbb4-pg removed"
ss -tln | grep -E ":(3020|5192|18777|15451) " || echo "ALL SBB4 PORTS FREE"
echo "J1RW3 DONE"
