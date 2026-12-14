# EFFICIENCY-LOG — X-W10 merge verification
candidate: ef131e4342f78526f144fc21fbbe729d7c827e0f (merge of 52fac51 + e42ea8b)
run window (UTC): 2026-12-14T00:42Z fullrun start -> 02:17Z reconciliation written
stack: sbxw10m (PG 16487 / API 3137 / web 5207 / graph stub 18781 / siteverify 18777 db-phase-free, browser-phase stub / turnstile 18788)
phases: install -> stackup#1 db-full (946) -> targeted db (12) -> stackup#2 aligned-5 -> browserup (do_wait wedge, exact-PID remedy) -> browser-full (63) -> targeted browser (1) -> audit (failures 0) -> stackup#3 supplementary (r5b attempt2, g1-09/g2-12 singleruns)
outcome: merge STOPPED pre-push, 2 out-of-set failures filed for narrow review; hard condition (quiet-window r5-search+r6b) pending
