#!/bin/bash
# Watch the sbj4 API during the rework fullrun rerun: every 5s record
# listener presence on 3050, the pid-file process state, and load/mem.
LOG=/root/dev/sbj4-api-watch.log
: > "$LOG"
for i in $(seq 1 720); do
  TS=$(date +%H:%M:%S)
  PID=$(cat /root/dev/sbj4-api.pid 2>/dev/null || echo none)
  ALIVE=no
  if [ "$PID" != "none" ] && kill -0 "$PID" 2>/dev/null; then ALIVE=yes; fi
  LISTEN=$(ss -ltn "sport = :3050" 2>/dev/null | grep -c LISTEN)
  LOAD=$(cut -d' ' -f1 /proc/loadavg)
  MEM=$(free -m | awk '/^Mem:/ {print $7}')
  echo "$TS pid=$PID alive=$ALIVE listen=$LISTEN load1=$LOAD memAvailMB=$MEM" >> "$LOG"
  sleep 5
done
