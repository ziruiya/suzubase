#!/bin/bash
# J1 rework adjudication runner: narrow db reruns + browser phase retry.
set -o pipefail
source /root/dev/sbb4-env.sh
export TURNSTILE_SITE_KEY=test-site-key
cd /root/dev/suzubase-xm1s
HASH=$(git rev-parse HEAD)
STAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EV=/root/dev/suzubase-xm1s/exceed-evidence/j1
mkdir -p "$EV"
echo "J1RW2 START candidate=$HASH at $STAMP"

bash /root/dev/sbb4-stackup.sh 2>&1 | tail -3 || { echo "STACKUP FAILED"; exit 1; }

run() {
  local name=$1; shift
  { echo "candidate: $HASH | narrow rerun: $name | started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"; taskset -c 0-3 nice -n 10 node --test --test-concurrency=1 "$@"; } > "$EV/rw-narrow-$name.log" 2>&1
  echo "narrow $name exit: $?"
}
run j1-form-variants packages/db/test/j1-form-variants.test.cjs
run j1-form-variants-2 packages/db/test/j1-form-variants.test.cjs
run hygiene-rollup packages/db/test/hygiene-rollup.test.cjs
run session-secret packages/db/test/p3-c-session-secret.test.cjs
run r5-search packages/db/test/r5-search.test.cjs
run r6b packages/db/test/r6b.test.cjs
run r7-calendar packages/db/test/r7-calendar-truncation.test.cjs
run j2-public-forms packages/db/test/j2-public-forms.test.cjs
run sample-guest packages/db/test/sample-guest.test.cjs

echo "=== waiting for 18777 to free (max ~120 min) ==="
for i in $(seq 1 120); do
  if ! ss -ltn "sport = :18777" 2>/dev/null | grep -q 18777; then echo "18777 free after $((i-1)) min"; break; fi
  if [ "$i" = "120" ]; then echo "BROWSER SKIPPED: 18777 still held after 120 min"; fi
  sleep 60
done
if ! ss -ltn "sport = :18777" 2>/dev/null | grep -q 18777; then
  echo "=== browserup ==="
  bash /root/dev/sbb4-browserup.sh 2>&1 | tail -2 || echo "browserup nonzero"
  { echo "candidate: $HASH | started: $STAMP | phase: rw2-browser-full"; taskset -c 0-3 nice -n 10 pnpm test:browser; } > "$EV/rw2-browser-full.log" 2>&1
  echo "browser exit: $?"
fi

echo "=== teardown (exact PID + cwd) ==="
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
ss -tln | grep -E ":(3020|5192|15451) " || echo "SBB4 PORTS FREE (18777 may remain foreign-held)"
ls /opt/suzubase > /dev/null && echo "/opt/suzubase present, untouched"
echo "J1RW2 DONE"
