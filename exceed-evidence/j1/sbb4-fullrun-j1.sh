#!/bin/bash
set -o pipefail
# J1 full verification runner.
# J2-MR-P3-1 guard, implemented: ALL environment exports happen here,
# before stackup is invoked -- never in a later interactive shell.
# The runner first waits for the shared sbb4 stack to be idle (no other
# line's `node --test` in flight) so a fresh stackup cannot destroy a
# sibling run.
source /root/dev/sbb4-env.sh
export TURNSTILE_SITE_KEY=test-site-key
cd /root/dev/suzubase-xm1s
HASH=$(git rev-parse HEAD)
STAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EV=/root/dev/suzubase-xm1s/exceed-evidence/j1
mkdir -p "$EV"
header() { echo "candidate: $HASH | started: $STAMP | phase: $1"; }

echo "=== waiting for stack idle (candidate $HASH) ==="
for i in $(seq 1 400); do
  if ! pgrep -f "node --test" > /dev/null; then echo "stack idle after $((i-1)) min"; break; fi
  if [ "$i" = "400" ]; then echo "ABORT: stack still busy after 400 min"; exit 1; fi
  sleep 60
done

echo "=== stackup ==="
bash /root/dev/sbb4-stackup.sh 2>&1 | tail -3 || exit 1

{ header db-full; taskset -c 0-3 nice -n 10 pnpm test; } > "$EV/db-full.log" 2>&1
echo "db exit: $?"

echo "=== alignment reproof (worker up) ==="
nohup taskset -c 0-3 nice -n 10 node apps/api/dist/worker.js > /root/dev/sbb4-worker-j1.log 2>&1 &
WORKER_PID=$!
sleep 5
if ! kill -0 "$WORKER_PID" 2>/dev/null; then echo "WORKER DIED"; tail -5 /root/dev/sbb4-worker-j1.log; else
  run() {
    local name=$1; shift
    { echo "candidate: $HASH | rerun: $name (worker up, fresh stack) | started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"; taskset -c 0-3 nice -n 10 node --test --test-concurrency=1 "$@"; } > "$EV/rerun-$name.log" 2>&1
    echo "$name exit: $?"
  }
  run align-w3-04 packages/db/test/batch3c-performance.test.cjs
  run align-p4-t5 packages/db/test/p4-t5-package-binding.test.cjs
  run align-r5b packages/db/test/r5b-attachments.test.cjs
  run align-sg-b-21 packages/db/test/r7-guests.test.cjs
  kill "$WORKER_PID" 2>/dev/null
  sleep 2
  kill -0 "$WORKER_PID" 2>/dev/null && kill -9 "$WORKER_PID" 2>/dev/null
  echo "worker stopped"
fi

echo "=== browserup ==="
bash /root/dev/sbb4-browserup.sh 2>&1 | tail -2 || exit 1

{ header browser-full; taskset -c 0-3 nice -n 10 pnpm test:browser; } > "$EV/browser-full.log" 2>&1
echo "browser exit: $?"

{ header audit-integrity; taskset -c 0-3 nice -n 10 node tools/audit/audit-integrity.mjs --sample 25 --seed 0.20261123; } > "$EV/audit-integrity.log" 2>&1
echo "audit exit: $?"

echo "=== teardown (exact PID + cwd) ==="
for port in 3020 5192 18777; do
  PID=$(ss -ltnp "sport = :$port" 2>/dev/null | grep -oP 'pid=\K[0-9]+' | head -1 || true)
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
ss -tln | grep -E ':(3020|5192|18777|15451) ' || echo "ALL SBB4 PORTS FREE"
ls /opt/suzubase > /dev/null && echo "/opt/suzubase present, untouched"
echo "J1 FULLRUN DONE"
