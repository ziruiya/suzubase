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

## Rule 3 — stackup and env must agree on the database passwords (hygiene merge, 2026-12-14)

The PostgreSQL container's `POSTGRES_PASSWORD` literal inside the
stackup script and the passwords embedded in the env file's
database URLs are two copies of the same secret. A stackup that
finds its container already existing never applies its literal, so
a disagreement between the two copies stays hidden for as long as
the container survives — and the first run that creates a FRESH
container (a merge run on a new port pair, say) adopts the stackup
literal and every migrate/API connection then fails password
authentication against the env file's URLs. The hygiene pair
(sbhyg-stackup.sh vs sbhyg-env.sh) carried exactly this latent
mismatch; it surfaced only when the hygiene merge run created its
own container.

Before stackup: verify the stackup script's `POSTGRES_PASSWORD`
matches the password in the env file's `ADMIN_DATABASE_URL`
(compare hashes or lengths — never print the secret into a log).
Fix any mismatch in the stackup script so the env file stays the
single source of truth.

## Rule 4 — launch servers in the open, and wait on real processes (tooling batch, 2026-12-14)

Two harness defects recurred across at least five batches before
they were traced:

(a) The browserup web-server launch line

    (cd apps/web && nohup taskset ... vite ... > log 2>&1 &)

wedges. Bash collapses the parenthesised subshell and its async
AND-list so that a bash whose child is the server stays in wait4
(do_wait) for the server's whole lifetime; the browserup script
never returns, a calling pipeline (`browserup.sh | tail`) hangs
with it, and the pid file records the subshell's pid rather than
the server's. Every affected run was unwedged by killing that
bash by exact pid (the server survives, reparented). The fixed
form launches the server as a plain top-level background job
whose wrapper execs through to the server binary, so `$!` IS
the server's real pid and nothing waits on it:

    nohup bash -c 'cd apps/web && exec taskset -c 0-3 nice -n 10 \
      ./node_modules/.bin/vite --host 127.0.0.1 --port <port> \
      --strictPort' > <log> 2>&1 < /dev/null &
    echo $! > <web.pid>

All seventeen browserup scripts in /root/dev were converted to
this form in the 2026-12-14 tooling batch; new scripts copy the
fixed form, never the parenthesised one.

(b) An idle-wait of the form `pgrep -f "node --test"` false-matches
any long-lived wrapper whose command line merely embeds the
literal (a `bash -c` string, an ssh-launched shell), so the wait
for a quiet stack can never fire. A wait predicate must count
only processes whose executable is actually node and whose state
is not zombie:

    for p in $(pgrep -f "node --test"); do
      [ "$(awk '{print $3}' /proc/$p/stat)" = "Z" ] && continue
      case "$(readlink /proc/$p/exe)" in */node) return 0 ;; esac
    done

## The run, in order

1. Fresh PostgreSQL container (own port, own data directory);
   run the Rule 3 password-consistency check, then create the
   runtime/admin roles.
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
