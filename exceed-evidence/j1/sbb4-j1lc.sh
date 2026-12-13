#!/bin/bash
# J1 lifecycle-fix verification: variant copy preserves created_at.
set -o pipefail
source /root/dev/sbb4-env.sh
export TURNSTILE_SITE_KEY=test-site-key
cd /root/dev/suzubase-xm1s
HASH=$(git rev-parse HEAD)
STAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EV=/root/dev/suzubase-xm1s/exceed-evidence/j1
mkdir -p "$EV"
echo "J1LC START candidate=$HASH (uncommitted fix on top) at $STAMP"

echo "=== preflight: sbb4 ports ==="
ss -tln | grep -E ":(3020|5192|18777|15451) " || echo "all sbb4 ports free"

echo "=== stackup (fresh, rebuild) ==="
bash /root/dev/sbb4-stackup.sh > "$EV/lc-stackup.log" 2>&1 || { echo "STACKUP FAILED"; tail -5 "$EV/lc-stackup.log"; exit 1; }
tail -4 "$EV/lc-stackup.log"
grep -A1 "migrate ok" "$EV/lc-stackup.log" | tail -1 | sed "s/^/migration count line: /"

echo "=== lifecycle file x5 ==="
for i in 1 2 3 4 5; do
  { echo "candidate: $HASH + lifecycle fix | run $i of j1-form-variants | started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"; taskset -c 0-3 nice -n 10 node --test --test-concurrency=1 packages/db/test/j1-form-variants.test.cjs; } > "$EV/lc-j1-run$i.log" 2>&1
  echo "j1 run$i exit: $?"
done

echo "=== db full ==="
{ echo "candidate: $HASH + lifecycle fix | started: $STAMP | phase: lc-db-full"; taskset -c 0-3 nice -n 10 pnpm test; } > "$EV/lc-db-full.log" 2>&1
echo "db exit: $?"

echo "=== audit-integrity ==="
{ echo "candidate: $HASH + lifecycle fix | started: $STAMP | phase: lc-audit-integrity"; taskset -c 0-3 nice -n 10 node tools/audit/audit-integrity.mjs --sample 25 --seed 0.20261123; } > "$EV/lc-audit-integrity.log" 2>&1
echo "audit exit: $?"

echo "=== teardown (exact PID + cwd) ==="
APIPID=$(cat /root/dev/sbb4-api.pid 2>/dev/null || true)
if [ -n "$APIPID" ] && [ -d "/proc/$APIPID" ]; then
  CWD=$(readlink "/proc/$APIPID/cwd" 2>/dev/null || true)
  case "$CWD" in /root/dev/suzubase-xm1s|/root/dev/suzubase-xm1s/*) kill "$APIPID"; echo "api $APIPID stopped" ;; *) echo "api pid $APIPID foreign cwd=$CWD left alone" ;; esac
fi
sleep 2
docker rm -f sbb4-pg > /dev/null 2>&1 && echo "sbb4-pg removed"
ss -tln | grep -E ":(3020|5192|18777|15451) " || echo "ALL SBB4 PORTS FREE"
ls /opt/suzubase > /dev/null && echo "/opt/suzubase present, untouched"
echo "J1LC DONE"
