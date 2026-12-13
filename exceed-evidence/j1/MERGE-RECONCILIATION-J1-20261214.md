# J1 merge reconciliation — merged tree (main 8aab78e + exceed/j1 @ 28f4924)

Merge commit: ed5c4a8 (branch exceed/j1-merge-20261214, --no-ff)
Candidate verified: ed5c4a865161a1c00df913c311e29a2309bb9c71

## Conflicts & intersection semantics (2 conflicts, union-resolved)
- apps/api/src/feature-gates.ts: both registrations kept (j5-connectors + j1-form-variants, both factoryState deferred).
- packages/db/migrations/meta/_journal.json: rebuilt as the tag union sorted by tag; idx renumbered 0..119 continuous; tail = 0117_j2_public_forms, 0118_j1_form_variants (in place), 0119_j5_connectors, 0120_j5_rule_group; main-side order for the first 117 entries unchanged. File diff vs main: +8/-1 lines only.
- Auto-merged intersections verified by line-count union arithmetic (merged = main + j1 - base, exact for openapi.ts, records.ts, web api.ts, schema.ts, db index.ts, i18n.tsx) and by content spot checks: schema.ts carries appFormVariants (J1), connectorConnections (J5) and the hygiene files-FK repoint to users (line 1517); migration.test.cjs expected-table list carries both connector_connections and app_form_variants.
- support.cjs / tools/audit/audit-integrity.mjs: main-side only, no intersection.

## Migrations
- Journal: 120 entries, idx 0..119 continuous, 0118 present.
- Live DB (fresh container, migrate-from-empty): SELECT count(*) FROM drizzle.__drizzle_migrations = 120; last created_at = 1797175057081 (0120 when).

## Harness recipe (per docs/merge-verification-harness.md)
- One env file sourced before stackup (Rule 1); config self-check recorded (j1merge-config-selfcheck.txt): SITEVERIFY=http://127.0.0.1:18777/siteverify, TURNSTILE_SITE_KEY=test-site-key, ATTACHMENT_DIRECTORY unset throughout.
- Rule 3: stackup POSTGRES_PASSWORD == env ADMIN_DATABASE_URL password (hash-compared, equal; same relation as the proven sbj5m pair).
- Ports: API 3126 / PG 16475 / Web 5199 / browser stub 18777 / Graph stub 18781 (canonical port, unmodified). ATTACHMENT_DIRECTORY unset for API, worker and tests in every phase.

## Results (logs: j1merge-*.log in this directory)
- db full: 933 tests / 927 pass / 6 fail = baseline 5 {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19} + W3-04 (aligned family). Out-of-set assertion failures: 0.
- Aligned-5 re-proof (stackup#2 fresh DB, worker running, ATTACHMENT_DIRECTORY unset): W3-04 5/5 PASS, P4-T5 PASS (exit 0), R5B (04+08) 8/8 PASS, SG-B-21 PASS (exit 0).
- J1 targeted (packages/db/test/j1-form-variants.test.cjs): 7/7 PASS.
- browser full: 62 / 59 / 3 fail = exactly the allowed set {DS-1, Gate 1, B2G-W6}.
- audit-integrity (merged tree, live run): exit 0, failures 0.
- API log snapshot: api-log-fullrun.log (Rule 2).

## Process note
- browserup wedged in its known do_wait hang (J1-S4-8 family) after stub+web were verified live; resolved per the established method by exact-PID kill of the browserup bash itself (pid 998317, cmdline verified); vite/stub/API unaffected, phase completed normally.
- Formal instance /opt/suzubase untouched throughout; no deployment.
