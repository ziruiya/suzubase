#!/bin/bash
set -o pipefail
# J1 db-full excess-failure diagnostics: isolated reruns on a fresh
# stack (env exports before stackup, per J2-MR-P3-1), then the
# alignment reproof done by the book (fresh stackup + worker up).
source /root/dev/sbb4-env.sh
export TURNSTILE_SITE_KEY=test-site-key
cd /root/dev/suzubase-xm1s
HASH=$(git rev-parse HEAD)
EV=/root/dev/suzubase-xm1s/exceed-evidence/j1
mkdir -p "$EV"

echo "=== stackup (diag) ==="
bash /root/dev/sbb4-stackup.sh 2>&1 | tail -2 || exit 1

run() {
  local name=$1; shift
  { echo "candidate: $HASH | isolated rerun: $name | started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"; taskset -c 0-3 nice -n 10 node --test --test-concurrency=1 "$@"; } > "$EV/diag-$name.log" 2>&1
  echo "$name exit: $?"
}
run p3-b-actions packages/db/test/p3-b-actions.test.cjs
run p3-closure packages/db/test/p3-closure.test.cjs
run p3-d-wave3 packages/db/test/p3-d-wave3.test.cjs
run p3-c-date-relative packages/db/test/p3-c-date-relative.test.cjs
run r3-spaces packages/db/test/r3-spaces.test.cjs
run j2-public-forms packages/db/test/j2-public-forms.test.cjs
run sample-guest packages/db/test/sample-guest.test.cjs

echo "=== fresh stackup for alignment reproof ==="
bash /root/dev/sbb4-stackup.sh 2>&1 | tail -2 || exit 1
nohup taskset -c 0-3 nice -n 10 node apps/api/dist/worker.js > /root/dev/sbb4-worker-j1diag.log 2>&1 &
WORKER_PID=$!
sleep 5
if ! kill -0 "$WORKER_PID" 2>/dev/null; then echo "WORKER DIED"; tail -5 /root/dev/sbb4-worker-j1diag.log; else
  run align2-w3-04 packages/db/test/batch3c-performance.test.cjs
  run align2-p4-t5 packages/db/test/p4-t5-package-binding.test.cjs
  run align2-r5b packages/db/test/r5b-attachments.test.cjs
  run align2-sg-b-21 packages/db/test/r7-guests.test.cjs
  kill "$WORKER_PID" 2>/dev/null
  sleep 2
  kill -0 "$WORKER_PID" 2>/dev/null && kill -9 "$WORKER_PID" 2>/dev/null
  echo "worker stopped"
fi

echo "=== teardown (exact PID + cwd) ==="
for port in 3020 5192 18777; do
  PID=$(ss -ltnp "sport = :$port" 2>/dev/null | grep -oP 'pid=\K[0-9]+' | head -1 || true)
  if [ -n "$PID" ]; then
    CWD=$(readlink "/proc/$PID/cwd" 2>/dev/null || true)
    case "$CWD" in
      /root/dev/suzubase-xm1s|/root/dev/suzubase-xm1s/*|/root/dev|/tmp) kill "$PID" && echo "port $port pid $PID stopped" ;;
      *) echo "port $port foreign pid $PID (cwd=$CWD); left alone" ;;
    esac
  fi
done
sleep 3
docker rm -f sbb4-pg > /dev/null 2>&1 && echo "sbb4-pg removed"
ss -tln | grep -E ':(3020|5192|18777|15451) ' || echo "ALL SBB4 PORTS FREE"
echo "J1 DIAG DONE"
