#!/bin/bash
# J1 rework verification runner (post-rebase candidate: 669d23f + fix 6cc5c78).
# J2-MR-P3-1 guard: ALL environment exports happen here, before stackup.
set -o pipefail
source /root/dev/sbb4-env.sh
export TURNSTILE_SITE_KEY=test-site-key
cd /root/dev/suzubase-xm1s
HASH=$(git rev-parse HEAD)
STAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EV=/root/dev/suzubase-xm1s/exceed-evidence/j1
mkdir -p "$EV"
header() { echo "candidate: $HASH | started: $STAMP | phase: $1"; }
echo "J1RW RUNNER START candidate=$HASH at $STAMP"

echo "=== preflight: sbb4 ports ==="
ss -tln | grep -E ":(3020|5192|18777|15451) " || echo "all sbb4 ports free"

echo "=== stackup #1 (fresh) ==="
bash /root/dev/sbb4-stackup.sh 2>&1 | tail -4 || { echo "STACKUP1 FAILED"; exit 1; }

echo "=== targeted cluster (5 files) ==="
{ header rw-targeted; taskset -c 0-3 nice -n 10 node --test --test-concurrency=1 \
  packages/db/test/p3-b-actions.test.cjs \
  packages/db/test/p3-closure.test.cjs \
  packages/db/test/p3-c-date-relative.test.cjs \
  packages/db/test/p3-d-wave3.test.cjs \
  packages/db/test/r3-spaces.test.cjs; } > "$EV/rw-targeted.log" 2>&1
echo "targeted exit: $?"

echo "=== db full ==="
{ header rw-db-full; taskset -c 0-3 nice -n 10 pnpm test; } > "$EV/rw-db-full.log" 2>&1
echo "db exit: $?"

echo "=== teardown stack #1 (exact PID + cwd) ==="
APIPID=$(cat /root/dev/sbb4-api.pid 2>/dev/null || true)
if [ -n "$APIPID" ] && [ -d "/proc/$APIPID" ]; then
  CWD=$(readlink "/proc/$APIPID/cwd" 2>/dev/null || true)
  case "$CWD" in /root/dev/suzubase-xm1s|/root/dev/suzubase-xm1s/*) kill "$APIPID"; echo "api $APIPID stopped" ;; *) echo "api pid $APIPID foreign cwd=$CWD left alone" ;; esac
fi
sleep 2
docker rm -f sbb4-pg > /dev/null 2>&1 && echo "sbb4-pg removed"

echo "=== stackup #2 (fresh, for alignment reproof) ==="
bash /root/dev/sbb4-stackup.sh 2>&1 | tail -4 || { echo "STACKUP2 FAILED"; exit 1; }

echo "=== restart API without ATTACHMENT_DIRECTORY ==="
APIPID=$(cat /root/dev/sbb4-api.pid 2>/dev/null || true)
if [ -n "$APIPID" ] && [ -d "/proc/$APIPID" ]; then
  CWD=$(readlink "/proc/$APIPID/cwd" 2>/dev/null || true)
  case "$CWD" in /root/dev/suzubase-xm1s|/root/dev/suzubase-xm1s/*) kill "$APIPID"; echo "api $APIPID stopped for env restart" ;; *) echo "ABORT: api pid $APIPID foreign cwd=$CWD"; exit 1 ;; esac
fi
for i in $(seq 1 40); do curl -s http://127.0.0.1:3020/health > /dev/null 2>&1 || break; sleep 0.5; done
env -u ATTACHMENT_DIRECTORY nohup taskset -c 0-3 nice -n 10 node apps/api/dist/main.js >> /root/dev/sbb4-api.log 2>&1 &
echo $! > /root/dev/sbb4-api.pid
for i in $(seq 1 240); do curl -sf http://127.0.0.1:3020/health > /dev/null && break; sleep 0.5; done
echo "API health (no ATTACHMENT_DIRECTORY): $(curl -s http://127.0.0.1:3020/health)"

echo "=== worker up (no ATTACHMENT_DIRECTORY) + alignment reproof ==="
env -u ATTACHMENT_DIRECTORY nohup taskset -c 0-3 nice -n 10 node apps/api/dist/worker.js > /root/dev/sbb4-worker-j1rw.log 2>&1 &
WORKER_PID=$!
sleep 5
if ! kill -0 "$WORKER_PID" 2>/dev/null; then echo "WORKER DIED"; tail -5 /root/dev/sbb4-worker-j1rw.log; else
  run() {
    local name=$1; shift
    { echo "candidate: $HASH | rerun: $name (fresh stack, API+worker+test all ATTACHMENT_DIRECTORY unset, worker up) | started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"; env -u ATTACHMENT_DIRECTORY taskset -c 0-3 nice -n 10 node --test --test-concurrency=1 "$@"; } > "$EV/rw-align-$name.log" 2>&1
    echo "align $name exit: $?"
  }
  run w3-04 packages/db/test/batch3c-performance.test.cjs
  run p4-t5 packages/db/test/p4-t5-package-binding.test.cjs
  run r5b packages/db/test/r5b-attachments.test.cjs
  run sg-b-21 packages/db/test/r7-guests.test.cjs
  kill "$WORKER_PID" 2>/dev/null
  sleep 2
  kill -0 "$WORKER_PID" 2>/dev/null && kill -9 "$WORKER_PID" 2>/dev/null
  echo "worker stopped"
fi

echo "=== browserup ==="
bash /root/dev/sbb4-browserup.sh 2>&1 | tail -2 || echo "browserup nonzero (continuing to browser run)"

{ header rw-browser-full; taskset -c 0-3 nice -n 10 pnpm test:browser; } > "$EV/rw-browser-full.log" 2>&1
echo "browser exit: $?"

{ header rw-audit-integrity; taskset -c 0-3 nice -n 10 node tools/audit/audit-integrity.mjs --sample 25 --seed 0.20261123; } > "$EV/rw-audit-integrity.log" 2>&1
echo "audit exit: $?"

echo "=== teardown final (exact PID + cwd) ==="
for port in 3020 5192 18777; do
  PID=$(ss -ltnp "sport = :$port" 2>/dev/null | grep -oP "pid=\K[0-9]+" | head -1 || true)
  if [ -n "$PID" ]; then
    CWD=$(readlink "/proc/$PID/cwd" 2>/dev/null || true)
    case "$CWD" in
      /root/dev/suzubase-xm1s|/root/dev/suzubase-xm1s/*|/root/dev|/tmp) kill "$PID" && echo "port $port pid $PID (cwd=$CWD) stopped" ;;
      *) echo "port $port held by foreign pid $PID (cwd=$CWD); left alone" ;;
    esac
  fi
done
sleep 3
docker rm -f sbb4-pg > /dev/null 2>&1 && echo "sbb4-pg removed"
ss -tln | grep -E ":(3020|5192|18777|15451) " || echo "ALL SBB4 PORTS FREE"
ls /opt/suzubase > /dev/null && echo "/opt/suzubase present, untouched"
echo "J1RW FULLRUN DONE"
