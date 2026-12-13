# Merge-verification harness — the standing recipe

How a batch candidate is verified before merge: a FRESH stack is
built from the candidate, the full db suite and browser suite run
against it, the alignment files are re-proved under the aligned
recipe, and everything lands in the batch's evidence directory.

Two rules in this recipe exist because batches burned hours without
them; they are part of the recipe, not optional extras.

## Rule 1 — env exports precede stackup (J2-MR-P3-1)

Every environment variable the stack needs (database URLs, test
secrets, feature env such as `ATTACHMENT_DIRECTORY` handling, stub
ports) is exported in ONE env file that is sourced BEFORE the
stackup script runs — never exported piecemeal in later shells.
The J2 merge run lost its first full pass to an env var exported
after the API had already started: the API silently ran with the
wrong configuration and the failures pointed at the product, not
the setup.

Corollary: immediately after stackup, run an API configuration
self-check (the API's own view of its effective configuration —
e.g. the public-key / status surfaces, or a boot-log grep for the
expected values) and record it in the evidence directory. A stack
whose API configuration does not match the env file does not run
any suite.

## Rule 2 — snapshot the API log into the evidence directory (ATF-MR-P3-1)

At the END of every full verification run (pass or fail), copy the
API process's log into the batch's evidence directory before the
stack is torn down. Several findings in past batches were only
adjudicable because a log happened to survive; the ATF batch's
transport error was diagnosable from the client side alone only by
luck. The snapshot is named with the run's phase
(e.g. `api-log-fullrun.log`) and is part of the run's evidence set.

## The run, in order

1. Fresh PostgreSQL container (own port, own data directory);
   create the runtime/admin roles.
2. Source the env file (Rule 1). Build the workspace
   (`pnpm -r --workspace-concurrency=1 build`) under the host's
   resource limits. Run migrations from empty.
3. Start the API (no worker for the db phase unless the batch's
   recipe says otherwise). Run the Rule 1 configuration self-check.
4. db phase: the full db suite; any external-service stub the suite
   expects (e.g. the Turnstile stub) is up before the suite starts.
5. Alignment re-proof: the alignment files run again on the SAME
   stack with the worker running and the aligned env (for the
   attachment/search family: `ATTACHMENT_DIRECTORY` unset for API,
   worker and tests alike).
6. Browser phase: web build served, the browser suite runs.
7. audit-integrity against the suite-populated database, with the
   sample size recorded next to the verdict.
8. Snapshot the API log into the evidence directory (Rule 2).
9. Tear the stack down by exact PID + working-directory checks —
   never by process-name patterns.
10. The evidence directory carries an EFFICIENCY-LOG whose header
    names the candidate hash and the run timestamps (HYG-P3-1).

Failure accounting compares the failing set against the batch's
allowed set (baseline + alignment, as re-proved in step 5). Any
failure outside the allowed set stops the merge.
