# EFFICIENCY-LOG — automation-startedat

- candidate: 4f5d808 (branch exceed/automation-startedat, base 52fac51)
- code + test commit: 13:38 JST (amended 13:47 for the ISO-string
  write shape, 13:56 for the test literal fix; product code unchanged
  after 13:47)
- run 1: aborted at build (TS2769, no tests ran)
- run 2 (full): 13:47–14:24 JST — install, stackup#1, targeted
  attempt 1, db full (946), audit-integrity, stackup#2, aligned-5,
  phase B
- reruns: 14:26–14:35 JST — j5 graph-stub remedy, targeted attempt 2
- teardown: 14:36 JST, exact PID + cwd, ports 3156/15504/18781 free,
  container sbsa-pg removed
- notes: full-suite wall time was dominated by cross-line host load
  (load avg ~4); the batch stayed inside UMIDORI limits
  (taskset 0-3 + nice) throughout.
