# Design decisions — fleet build

One entry per decision: **Decision**, **Alternatives considered**, **Why**, **Date**. Append new
entries at the bottom; never rewrite an old one — add a new entry that supersedes it.

## D1: Reverse CLAUDE.md's single-process rule for the fleet

**Decision.** CLAUDE.md's bullet "Do NOT build scaling infra (queues, clusters, multi-tenant
plumbing). Single process." is replaced by a single-machine fleet scope: Postgres job queue, worker
processes, leases and fencing, Docker Compose, per `docs/FLEET_BRIEF.md`. Every other non-negotiable
(Surface abstraction, ranked semantic locators, the four-way result union, the single policy gate,
redaction, escalation owner token) is unchanged. Multi-machine (Kubernetes, autoscaling) and desktop
surfaces stay out of scope and design-only.

**Alternatives considered.**
- Leave CLAUDE.md alone and build the fleet anyway — every future Claude Code session would push
  back on, or quietly "fix", fleet code against a rule that says not to write it.
- Build the fleet in a separate repo — duplicates replay and the mock bank, and "extend replay,
  don't fork it" becomes impossible.
- Delete the rule entirely — loses the useful limit (no distributed infra).

**Why.** The original rule was right for the original scope: one browser, one human, a demo.
The fleet is a deliberate new scope, and the rule must say so in the file the assistant reads first.
Narrowing rather than deleting keeps the real boundary: one machine.

**Date.** 2026-11-09

## D2: Postgres (`SKIP LOCKED`) over Redis or a queue library

**Decision.** Jobs, leases, fencing tokens, commit intent and circuit-breaker state live in
Postgres. Workers dequeue with `SELECT … FOR UPDATE SKIP LOCKED`.

**Alternatives considered.** Redis (lists/streams, or BullMQ on top of it); a Postgres queue
library (e.g. graphile-worker, pg-boss); an in-process queue.

**Why.** The brief's reason: one store keeps job state, the lease, and the commit intent in the
same transaction, which is what makes recovery correct. "Confirm the lease is still held with this
token, then set `committing`" must be atomic; with Redis that spans two systems. `SKIP LOCKED` lets
many workers dequeue without blocking each other. A queue library would hide the lease/fencing
rules this project exists to demonstrate and to defend in an interview, so the SQL is written by hand.

**Date.** 2026-11-09

## D3: Hand-author the transfer and history-lookup capability artifacts

**Decision.** The `transfer` and `transfer-history-lookup` Capability artifacts are written by hand
in the same shape as `artifacts/open-sub-account-confirmed.json`, validated through
`deserializeCapability`, approved with a recorded reason in `status/`, and covered by replay tests.
No LLM discovery run produces them.

**Alternatives considered.**
- Run `rote discover` for both flows — needs an API key and costs money, and discovery stops at
  confirmation screens by design, so it can never produce the final irreversible "Submit" step.
- Discover the read-only history lookup with the LLM and hand-author only the transfer — possible
  later as extra evidence (an open question for the reviewer), but not needed for the fleet.

**Why.** $0 cost, deterministic and reviewable. The precedent is already in the repo:
`open-sub-account-confirmed.json` (added in commit 0a3b247 with the escalation feature) is the one
artifact whose final step is a risky "Confirm", which discovery by design never produces — it sits
beside the discovery-produced `open-sub-account.json`. The artifact schema and
replay engine are unchanged, so nothing about the fleet depends on how the artifact was authored.

**Date.** 2026-11-09

## D4: Run workers as Docker Compose services so chaos uses real signals

**Decision.** Workers (and the mock bank, API, Postgres, telemetry) run as Docker Compose services.
The chaos script uses `docker kill --signal=KILL <worker>` for crashes and `docker pause` /
`docker unpause` for the zombie-worker scenario.

**Alternatives considered.**
- Spawn workers as host Node processes and kill them from the chaos script — on Windows,
  `process.kill`/`taskkill /F` is `TerminateProcess` (an acceptable SIGKILL stand-in), but there is
  **no SIGSTOP/SIGCONT**, so the paused-worker scenario cannot be done faithfully.
- Emulate the pause by suspending the process with a native helper (e.g. `NtSuspendProcess`) —
  Windows-only, fragile, and not what a Linux deployment would experience.
- Fault-injection flags only, no real signals — fine for the CI crash-before/after-submit tests
  (which still use in-process flags), but it does not prove behavior under messy real kills.

**Why.** `docker pause` uses the cgroup freezer, which has the real SIGSTOP-like effect (the
process, including its heartbeat timer, stops mid-flight and later resumes) on any host OS, and
`docker kill --signal=KILL` is a real SIGKILL to PID 1 of the container. The same chaos script then
runs unchanged from PowerShell, CI or Linux. Verified available on 2026-11-09: Docker 29.9.3,
Compose v5.7.0. Cost: containers need ~4 GB of Docker VM memory to host many Chromium workers
(see the open question about memory).

**Date.** 2026-11-09

## D5: The mock bank truncates memos at 64 characters; the fleet writes a job-derived key

**Decision.** The mock bank silently truncates the memo to 64 characters when a transfer is
submitted, and stores and shows the truncated value (the confirm page still shows what was typed).
Consequence: the fleet writes a **job-derived key, `rote-<job uuid>` (41 characters)**, into the
memo, never the raw client `Idempotency-Key`, which can be any length. The two are equivalent for
our purpose because each idempotency key maps to exactly one job, so finding the job's key in the
history finds that client request's transfer.

**Alternatives considered.**
- Put the client's `Idempotency-Key` into the memo — breaks silently for keys over 64 characters:
  the stored memo is cut, and the history lookup for the full key finds nothing, which looks like
  "not committed" and invites a duplicate.
- Reject over-long memos in the bank — unlike real banks, and it would hide the hazard instead of
  testing for it.
- Hash the client key to a fixed length — works, but the job uuid already exists and is unique.

**Why.** Real banks truncate free-text fields without telling the operator. Making the mock do the
same forces the fleet's key to fit, and the 41-character key fits with room to spare.

**Date.** 2026-11-09

## D6: A write-then-error bank mode (`/control/errors/after-write`)

**Decision.** Besides `errors/on` (503 before any write), the mock bank has `errors/after-write`:
on `POST /member/:id/transfer/confirm` it appends the ledger row and then returns the 503 "System
unavailable" page. `errors/off` clears both. The fleet must treat any error observed **after the
commit intent** as "unknown, verify via history", never as "failed, retry".

**Alternatives considered.**
- Only the before-write error — a retry-on-error policy would pass every test, hiding the bug.
- Make the bank fail randomly after writing — harder to reproduce and to assert; a deterministic
  mode gives a test that fails if the fleet ever retries blindly.

**Why.** This is the realistic duplicate trap: the bank commits, then the worker sees an error
(timeout, 5xx, dropped connection). It is the same situation as a crash after submit, reached by a
different route. A test with this mode leaves exactly one ledger row while the page shows an error.

**Date.** 2026-11-09

## D7: Fleet workers run only approved capabilities; never pass `approveUnattended`

**Decision.** Fleet workers run only capabilities whose status is `approved`. They never pass
`approveUnattended` to `runReplay`/`invokeCapability`.

**Alternatives considered.**
- Let workers run draft capabilities unattended via `approveUnattended` so they accrue confidence
  runs — that is exactly the path that writes `status/<id>.json` after a run.

**Why.** `recordConfidenceRun` writes the status file only for draft capabilities, and its
read-modify-write has a documented lost-update race (`src/confidence/store.ts`). Approved
capabilities are never written, so concurrent workers share no mutable file state. The two transfer
artifacts are approved by hand with a recorded reason (Step 3) before any worker runs them.

**Date.** 2026-11-09

## D8: Retry the transient screenshot failure inside `WebSurface.perceive()`

**Decision.** `perceive()` retries `page.screenshot()` up to 3 attempts in total, only when the
error message matches `/Unable to capture screenshot/`, with a 100 ms × attempt backoff. Any other
error, or the third failure, throws exactly as before. Each retry increments a public read-only
`screenshotRetries` counter on the surface, which the fleet will report as a metric.

**Alternatives considered.**
- **Cap test parallelism** (vitest `maxWorkers`/`fileParallelism: false`) — makes the test suite
  green by making the machine less busy. It only hides the problem in tests: the fleet runs many
  browsers on one machine *by design*, so production would hit the same failure with nothing to
  absorb it.
- **Catch it in the fleet worker** — the worker would see a throw from `runReplay` and would have
  to decide whether to retry the whole job. After the irreversible click that is exactly the wrong
  moment to throw, and the worker cannot tell a screenshot hiccup from a real crash. It also leaves
  every non-fleet caller (CLI, catalog HTTP, tests) unprotected.
- **Degrade: return an empty screenshot on failure** — keeps replay going but silently loses
  evidence, and a failure that is not transient would never surface.

**Why.** The failure is a transient Chromium hiccup under CPU load (measured: 4 of 4 unpatched full
runs failed; with a retry, 6 of 6 passed and every retry succeeded on its first attempt). The fleet
creates exactly that load on purpose, so the fix belongs at the lowest layer that sees it, where it
protects every caller. The narrow message match and the attempt cap keep real errors loud, and the
counter keeps the retries visible instead of hidden.

**Date.** 2026-11-09

## D9: Chaos at 4 workers; load test at 1, 2, 4 and 6 workers

**Decision.** Chaos runs use 4 workers. The load test runs 1, 2, 4 and 6 workers (not the brief's
1, 2, 4 and 8) and reports where throughput stops growing and why.

**Alternatives considered.**
- Keep the brief's 8 workers — with ~4 GB for Docker, 8 Chromium workers plus Postgres, the mock
  bank, the API and the telemetry stack would likely run out of memory, and an OOM-killed worker
  in a chaos run is indistinguishable from a chaos kill, which corrupts the result.
- Raise Docker's memory allocation — the laptop has 8 GB in total; giving Docker more starves the
  Windows host that runs the tests and the IDE.
- Run workers on the host instead of in Docker — gives up real `docker pause`/`kill` (D4).

**Why.** The builder's laptop has 8 GB RAM and Docker gets about 4 GB (`docker info`, REPO_NOTES
Q7). 4 workers leaves headroom so chaos kills are the only kills. Stepping the load test to 6 finds
the real memory ceiling instead of assuming it, and the brief itself prefers an honest "it flattens
at N workers because each context needs X MB" to a big number.

**Date.** 2026-11-09

**Amendment (2026-12-14, Step 15): the load test ran 8 workers too.** The step's request asked for 1, 2, 4, 6 and 8,
with the observability stack off, and an OOM at 8 counted as a finding. There was none: at 8 workers each worker
peaked at about 230 MiB, and the Docker VM kept at least 1,060 MiB available (D80). The memory ceiling this decision
guarded against is not reached at 8 workers without the telemetry stack. Chaos stays at 4 workers.

## D10: "The commit may have happened" is an optional `commitUncertain` field, not a fifth status

**Decision.** `ReplayResult`'s `business_outcome`, `needs_human` and `failure` members gain an
optional `commitUncertain: { irreversibleStepId, detail }` (`src/artifact/replayResult.ts`).
`runReplay` sets `irreversibleAttempted` right *before* it dispatches the irreversible click, and
`finish()` (the one function every result goes through) adds the field to every non-success result
from then on. `success` never carries it. Meaning: **present → verify (history lookup) before any
retry; absent on a non-success → nothing irreversible was attempted, a blind retry is safe.** Once
the attempt is made, replay also stops applying recoverable retries/reloads, never repeats the
irreversible step (operator mode: a "retry" after hand-back becomes a terminal `needs_human`), and
turns any throw into `failure`/`unknown` with the field. The CLI prints a distinct warning line.

Fleet rule (built on Day 2): `business_outcome` + `commitUncertain` → verify via history. 1 match →
the job succeeded. 0 matches → record the business outcome as **final, no retry**. A bank refusal
is never looped until `max_attempts`.

**Alternatives considered.**
- A fifth status `commit_unknown` — changes CLAUDE.md's four-way union (a non-negotiable) and throws
  away the real classification ("503 after Submit" is still a `failure`; "Insufficient funds on the
  confirm POST" is still a `business_outcome`).
- `failure.category: "commit-unknown"` — covers only `failure` and overwrites the real category;
  `business_outcome`/`needs_human` after Submit would have nowhere to say it.
- Leave it to the caller to infer from `atStepId` — every caller would have to know which step is
  irreversible, and a throw after the click would carry no result at all.

**Why.** Step 3 measured the trap: with `errors/after-write` the bank commits, the page shows a 503,
and replay returned a plain `failure` that a retry-on-failure caller would repeat. A
"transient right after Submit" test, run against the old rules, showed the worse case: replay's
recoverable reload re-posted the confirm form and reported `success` with a commit made by the
*second* POST. An additive optional field keeps every existing consumer compiling and every old
result parsing, while making the dangerous case explicit and set in one place. Reviewer approved the
field and the `business_outcome` coverage (step-04 reviewer decisions 1 and 3).

**Date.** 2026-11-09

## D11: Abort and hook errors reject; they never return a `ReplayResult`

**Decision.** If `onIrreversible.before()` throws, the click never happens and `runReplay` rejects
with that same error, unwrapped. If `after()` throws, `runReplay` rejects with its error. If
`signal` aborts (already at entry, or mid-run), replay closes its context at once and rejects with
`signal.reason`, even after the irreversible attempt; evidence gets one `aborted` entry
(`reason`, `irreversibleAttempted`), no `result` entry and no confidence write. Abort wins over a
hook error. In every case the run's context is closed before the promise settles.

**Alternatives considered.**
- Return a `failure` carrying `commitUncertain` on abort after the attempt — gives a worker that has
  already lost its lease something that looks recordable.
- Wrap hook errors in a replay error type — the fleet would have to unwrap its own fencing error to
  recognize it.
- Let the run finish after an abort and discard the result — keeps clicking on a job another worker
  now owns.

**Why.** The fleet aborts only when its heartbeat has lost the lease, and its hooks throw only for
its own reasons (fencing). In both cases the fleet owns the outcome: a stale worker must record
nothing, and the next lease holder recovers by reading the bank's history. A rejection is the one
shape a worker cannot accidentally persist as a job result. Reviewer approved (decision 2).

**Date.** 2026-11-09

## D12: `onIrreversible.after()` runs once the bank has answered, with a bounded wait

**Decision.** After the irreversible click, replay waits up to **10 s** for the main frame's
resulting navigation to reach `load` (`WebSurface.watchNextNavigation`, attached *before* the click
so the navigation can't be missed), then calls `after()`. A timeout or error in that wait does not
throw: it is recorded as an `irreversible_settle` evidence entry (`loaded: false`, `reason`) and
`after()` still runs. `after()` also runs if the click itself threw.

**Alternatives considered.**
- Call `after()` as soon as the click resolves (the original plan) — Playwright's click can resolve
  before the POST is processed, so a crash-after-submit test would sometimes see 0 rows and sometimes
  1, which proves nothing.
- Wait for a specific success page — couples the hook to each capability's success condition, and a
  503 or business-outcome answer would never arrive.
- Throw when the wait times out — turns a slow bank into a lost result right after the commit, the
  worst moment to throw.

**Why.** The crash-after-submit test is only meaningful if, when `after()` fires, the bank has
already processed the POST: then the ledger has exactly one row and the fleet must find it via
history. Waiting for "load" of whatever page comes back (success, error or 503) gives that, for
every outcome, without knowing the capability. Bounded, because a hung bank must not hang a worker.
Cost: a click that navigates nowhere (e.g. a Submit that was never found) waits the full 10 s; this
only happens on an already-failing run. Reviewer decision 7.

**Date.** 2026-11-09

## D13: Reuse the worker's browser; workers enter through `invokeCapability`

**Decision.** `ReplayOptions.browser` (and `WebSurfaceOptions.browser`): replay opens a fresh
context on the given browser and closes only that context on every exit path. `headless` is ignored,
not rejected, when a browser is passed. `invokeCapability` passes `browser`, `onIrreversible`,
`signal`, `evidenceBaseDir` and `statusDir` through to `runReplay`; fleet workers call
`invokeCapability`, never `runReplay` directly.

**Alternatives considered.**
- One browser per job (today's behavior) — a Chromium launch per job costs time and memory the
  4 GB Docker VM doesn't have (D9).
- Throw when both `headless` and `browser` are given — `invokeCapability` always passes `headless`,
  so the fleet's own call would throw.
- Workers call `runReplay` and resolve tenant overrides themselves — a second copy of tenant
  resolution that can drift from the CLI and HTTP paths.

**Why.** One browser per worker and one context per job is the brief's model: contexts don't share
cookies (tested with two concurrent runs) and are cheap to create and destroy. Routing workers
through `invokeCapability` keeps param validation and tenant resolution in one place for CLI, HTTP
and fleet. Reviewer decisions 4 and 5.

**Date.** 2026-11-09

## D14: Scope business-outcome recognizers to the bank's error box, without a schema change

**Decision.** The transfer and history-lookup `knownOutcomes` are `elementPresent` recognizers whose
target is a single `css` strategy on the error-message element, e.g.
`.msg1.err:has-text("Insufficient funds")` (Playwright's `:has-text` through `page.locator`),
instead of whole-page `textPresent`. `RECIPIENT_CLOSED` requires both "Recipient" and "is closed.".
Both artifacts are now 1.1.0. Added `REQUIRED_FIELD_MISSING` ("is required.").

**Alternatives considered.**
- Keep whole-page `textPresent` — the confirm and history pages display the memo, so a memo
  containing "Insufficient funds" or "Record not found" was reported as that business outcome
  (test written first; it failed with `NO_SUCH_MEMBER`).
- Add a scoped recognizer kind to the schema (e.g. `textPresent` with a `within` descriptor) — cleaner
  and surface-neutral, but a schema change, which this step was told not to make.
- Choose memo text that can never collide — the fleet controls its own memo (`rote-<uuid>`), but
  other operators' memos appear in the same history.

**Why.** It closes a real false positive that would mislabel a committed transfer, and in the
lookup it would break the fleet's verify step, using vocabulary the schema already has. Limits,
recorded in REPO_NOTES: the descriptor is CSS-only (no semantic strategy exists for a non-interactive
message box), and `:has-text` is Playwright-specific, so a future `DesktopSurface` would need its
own equivalent; if the bank's error markup changes, these recognizers stop matching and the run ends
in a `failure` at the Submit step (no Submit button on the re-shown form) instead of a
`business_outcome`. Nothing is submitted, but the result carries a conservative `commitUncertain`
(see the REPO_NOTES limitation on a Submit that is never found). A scoped recognizer kind is the
proper fix in a reviewed schema step.

**Date.** 2026-11-09

## D15: Approvals are bound to the artifact version; all five committed approvals backfilled

**Decision.** Every approval (auto-promotion and `catalog approve`, with or without a reason) records
`approvedVersion` in `status/<id>.json`. `checkApproval(id, version, …)` refuses an approved status
whose `approvedVersion` differs from the artifact's `version` ("approved for 1.0.0, artifact is
1.1.0; re-approve"), in either direction (an upgrade or a downgrade). A status with no
`approvedVersion` still parses and is still allowed, and the gate's reason says it is grandfathered.
Runs record their version too, and the auto-promotion streak counts only runs of the version being
promoted. The catalog lists a stale approval as `draft`.

The five committed status files were **backfilled** with `approvedVersion: "1.0.0"`, leaving
`approvedAt` and `approvedReason` untouched:
- `member-lookup`, `open-sub-account`, `open-sub-account-confirmed`: each artifact has exactly one
  commit in git history (034faf1 / 0a3b247, 2026-08-13), always at 1.0.0, never edited; they were
  approved on 2026-09-03 (d05edca). So "approved for 1.0.0" is a fact, not a guess.
- `transfer`, `transfer-history-lookup`: approved in Step 3 (f1f2e8b) when both were 1.0.0 (776c86b),
  then bumped to 1.1.0 in Step 4 (b9ecaa2) with no re-approval, which is exactly the gap. After the
  backfill, both are **refused** at 1.1.0 until re-approved on the basis of a new 1.1.0 evidence run
  (`evidence/transfer-replay-1.1.0/`).

**Alternatives considered.**
- *Leave the three grandfathered files without a version* (allowed forever with a "grandfathered"
  reason). That keeps the gap open for exactly those three: anyone could edit `member-lookup.json`,
  bump it, and it would still run unattended. The history needed to backfill honestly exists, so
  there is no reason to keep the hole.
- *Leave the transfer pair without a version, then re-approve.* The 1.1.0 evidence run would then
  run under an approval that really covered 1.0.0, labelled "grandfathered", which is untrue.
- *Store a content hash instead of (or as well as) the version.* Catches an edit that forgets to bump
  the version, which the version alone does not. But artifacts are hand-edited JSON (CRLF/LF and
  formatting changes would invalidate approvals for no behavioral change), and the schema already
  says the version is bumped when the flow changes. Noted as a possible later hardening; not done.
- *Flip a stale approval back to `draft` on disk.* The file would stop recording what was actually
  approved. The gate already refuses it; the catalog shows it as draft.

**Why.** An approval is a claim about specific, tested behavior. An artifact edit changes the
behavior (Step 4 changed every business-outcome recognizer of `transfer`), so the claim must not
carry over silently. The missing-version path stays for files written before this change (and for
any outside this repo), but no committed file uses it any more; it is tested, not relied on.

**Date.** 2026-11-09

## D16: `pg` (node-postgres) as the driver

(Drafted as D15 in docs/plans/step-05.md §10; renumbered because D15 went to version-bound
approvals, which landed first.)

**Decision.** `pg` 8.23 with an explicit `Pool` per process and one checked-out client per
transaction, through a single helper, `withTransaction` (`src/queue/db.ts`). `int8` is parsed to
`number` by a per-pool type parser that throws above `Number.MAX_SAFE_INTEGER`.

**Alternatives considered.** `postgres` (postgres.js): faster, with a tagged-template API and
`sql.begin()` transactions. `pg-promise`. A query builder (Kysely, Knex).

**Why.** The queue's correctness lives in a few hand-written transactions (D2). `pg` keeps each one
literal: a SQL string, a parameter array, and `BEGIN`/`COMMIT` on a client you can see. postgres.js's
tagged templates build SQL from fragments and pin connections implicitly inside `sql.begin`, which
hides exactly what this project needs to show and defend. `pg` is the most widely deployed Node
driver, so its `SKIP LOCKED` usage and pool error handling are well trodden, and its throughput is far
beyond what a few browser workers generate. Cost: CommonJS (imports fine from ESM) and `int8` as
strings, handled by the guarded parser (a rounded fencing token could compare equal to another).

**Date.** 2026-11-09

## D17: Plain `.sql` migrations and a small runner, no ORM

(Drafted as D16.)

**Decision.** Forward-only numbered files in `db/migrations/`; `src/queue/migrate.ts` (~130 lines)
applies each pending file in its own transaction together with its `schema_migrations` row, under a
session advisory lock keyed on `current_schema()`, with SHA-256 checksums computed after CRLF → LF.
An applied file that was edited or deleted fails the run. `.gitattributes` pins `*.sql` to LF.
`rote db migrate` / `npm run db:migrate`; Step 6's workers and API run it at startup.

**Alternatives considered.** An ORM with migrations (Prisma, Drizzle, TypeORM); node-pg-migrate;
Knex migrations; graphile-migrate.

**Why.** The schema is part of the design being reviewed: constraints, partial indexes and a
generated column read best as the SQL Postgres runs. An ORM would add a second schema language, a
generator and a runtime the project doesn't otherwise need (CLAUDE.md is schema-first with Zod). The
runner is small enough to test fully: concurrent starts apply once, a failing file rolls back whole
and releases the lock, CRLF and LF checkouts agree (all in `migrate.db.test.ts`).

**Date.** 2026-11-09

## D18: The per-tenant cap is a recount under a tenant row lock; a tenant that yields nothing is excluded and the claim retried

(Drafted as D17; adjusted for reviewer decision 6.)

**Decision.** Dequeue (`src/queue/dequeue.ts`), one transaction per try: (1) claim a tenant row with
queued work and a probable free slot, `FOR UPDATE OF t SKIP LOCKED`, oldest waiting job first;
(2) recount active jobs (`running`, `committing`, `verifying`) in a fresh statement; (3) pick the
oldest queued job `FOR UPDATE SKIP LOCKED`; (4) lease it (attempt + 1, fencing_token + 1, expiry =
`now()` + lease); (5) insert the attempt row. If (2) finds the tenant full or (3) finds no job (its
rows locked by another transaction), the try is rolled back and (1) runs again **excluding that
tenant**; each retry excludes one more tenant, so the loop is bounded by the tenant count.

**Alternatives considered.**
- A count in the same transaction with no lock: write skew (two dequeuers each count 1 under cap 2
  and both lease). Forced in `dequeue.db.test.ts`: 3 active under cap 2.
- `pg_try_advisory_xact_lock(hashtext('tenant:'||id))`: equivalent serialization, but hash collisions
  can make two tenants share a lock, and the lock is invisible in the schema.
- `SERIALIZABLE`: correct, but turns contention on a popular tenant into serialization-failure retry
  loops.
- Returning `null` when the claimed tenant yields nothing (the plan as first drafted): the reviewer
  found the starvation bug, where a tenant whose queued jobs were all exhausted (or row-locked) was
  claimed first and dequeue returned `null` while other tenants had work.

**Why.** It is correct under `READ COMMITTED` and deterministic, and it reuses the `SKIP LOCKED`
primitive the queue already depends on. A tenant being claimed by someone else is skipped, not waited
on. Exclude-and-retry means a dequeue never returns `null` while an unlocked tenant with room still
has a dequeueable job, and exhaustion can no longer cause it at all: the schema forbids a queued job
with no attempts left (D21). Measured (`evidence/step-05-queue/check.txt`): 300 jobs, 16 dequeue loops,
cap 2, max active per tenant 2 over 2045 samples, 0 duplicate ids. Known cost: a dequeuer that finds a
tenant's row locked by another dequeuer skips it, so with one hot tenant it can return `null` while a
slot is momentarily free; the worker's next poll picks it up (REPO_NOTES "Known limitations" 7).

**Date.** 2026-11-09

**Note (Step 14, 2026-12-13): the cap confirmed at fleet level.** The breaker demo samples the active jobs per tenant
every second, on the database clock, with 4 real worker containers: at most 2 per tenant over 212 samples
(`evidence/step-14/breaker-demo-hard/check.txt`, judge item 7), and the same in the drift run and the counterfactual.
D75 restates the guarantee for held jobs: dequeue returns null only when no unexcluded, unlocked tenant has a
*dispatchable* due job within its cap.

## D19: Enqueue is one `INSERT … ON CONFLICT (tenant_id, idempotency_key) DO UPDATE` (no-op) `RETURNING`; keys are unique per tenant

(Drafted as D18; adjusted for reviewer decision 3.)

**Decision.** `src/queue/enqueue.ts`: a single statement that inserts or returns the existing job for
`(tenant_id, idempotency_key)`, with `(xmax = 0) AS created` to choose 201 vs 200 in Step 6. A
returned row whose `request_hash` differs from the caller's → `IdempotencyKeyConflict` (409), the
original job untouched. `UNIQUE (tenant_id, idempotency_key)`, not a global unique key.

**Alternatives considered.**
- `DO NOTHING` + `SELECT` in one statement: loses the race. Forced in `enqueue.db.test.ts`: B blocks
  on A's uncommitted insert, A commits, and B's statement returns **zero rows** (its `SELECT` reads the
  snapshot from before A committed). Pinned by a test.
- `DO NOTHING`, then a second statement: works under `READ COMMITTED` but is two round trips.
- An advisory lock on the key.
- A globally unique key (the brief's wording; plan open question 3): tenant B would get a 409 on a key
  tenant A had used, which tells B something about A's traffic, a cross-tenant leak.

**Why.** One statement returns the winning row to every concurrent caller (20 connections × 25
rounds: one job per round, every caller got its id). Per-tenant keys keep tenants independent; the
same key in two tenants is two jobs (tested). Cost: one dead tuple per duplicate request.

**Date.** 2026-11-09

## D20: Test isolation is one Postgres schema per test file in a separate `rote_test` database; `npm run test:unit` skips the DB files

(Drafted as D19; plus reviewer decision 9.)

**Decision.** `src/queue/testDb.ts` creates `rote_test` on demand (42P04/23505 = already exists), a
schema `t_<file>_<random>` per DB test file with a pool whose `search_path` is that schema, runs the
real migration runner into it, and drops it in `afterAll`. DB test files are named `*.db.test.ts`.
Without Postgres they fail loudly with `PostgresUnreachableError` ("run `docker compose up -d
postgres`", password redacted); there is no skip condition. `npm test` is the full suite;
`npm run test:unit` = `vitest run --exclude "**/*.db.test.ts"`.

**Alternatives considered.** Roll back a transaction per test (breaks the multi-connection
concurrency tests); a database per file from a template (slower, and fails if the template has an open
connection); a fresh container per run (slow on a 4 GB Docker VM and hides migration problems behind a
fresh init); skipping DB tests when Postgres is down (hides a red build).

**Why.** Parallel vitest files can't see each other's rows, every file exercises the migrations, and
setup costs milliseconds. The unit split lets pure code changes be checked without Docker while
`npm test` stays the gate.

**Date.** 2026-11-09

## D21: States are `text` + `CHECK`; `business_outcome` is a terminal state; a queued job always has an attempt left

(Drafted as D20; plus reviewer decisions 2 and 6.)

**Decision.** `jobs.state` ∈ `queued, running, committing, verifying, succeeded, business_outcome,
failed, needs_human`. `CHECK (state <> 'queued' OR attempt < max_attempts)`
(`jobs_queued_has_attempts_left`). **Day-2 recovery moves an exhausted job to `failed`, never to
`queued`**; the constraint rejects the latter (tested).

**Alternatives considered.** A Postgres `enum` (`ALTER TYPE … ADD VALUE` can't be used in the
transaction that adds it); recording a bank refusal as `succeeded` or `failed` with the code in
`result`; filtering exhausted jobs in the dequeue query only (the plan as drafted, which caused the
starvation bug in D18).

**Why.** `CHECK` constraints evolve in an ordinary transactional migration. A refused transfer is
neither a success nor a failure: CLAUDE.md calls that distinction load-bearing for replay results, and
the step-04 reviewer rule makes a business outcome final, no retry, so the job table says so without
parsing `result`. Making "queued ⇒ dequeueable" a database invariant removes a whole class of
"looks like work, yields nothing" states instead of patching each query.

**Date.** 2026-11-09

## D22: Every lease-time comparison uses the database clock

(Reviewer decision 7.)

**Decision.** Lease expiry is set as `now() + make_interval(secs => $n)` in SQL, and every later
comparison (expired-lease recovery `lease_expires_at < now()`, heartbeat extension, the commit-intent
token-and-lease check) is computed in SQL against the database's `now()`. A worker never sends a
timestamp it computed. Day 2 must keep this rule.

**Alternatives considered.** Workers compute `Date.now() + lease` and send it; workers compare a
fetched `lease_expires_at` with their own clock.

**Why.** Containers' clocks drift and can be wrong (a paused container resumes with a stale view, a VM
clock jumps). With one clock, the database's, "is this lease alive" has one answer for every worker;
with many, a live lease can look expired to one worker (two workers run the job) and a dead one alive
to another (a job is stuck). Tested: a worker whose JS clock is an hour ahead still gets a ~30 s lease
by the database's clock; no dequeue statement takes a timestamp parameter.

**Date.** 2026-11-09

## D23: Job params hold business params only: credentials and the irreversible memo are never stored

(Reviewer decision 1, plus one addition for review.)

**Decision.** Enqueue rejects params naming any input the capability marks `redact: true`
(`CredentialsInParamsError`, checked first, never echoes the values). `request_hash` is computed over
the stored params, so it covers only non-secret ones. The remaining params are validated **strictly**
against the capability's other inputs (an unknown key is `InvalidParamsError`). Addition: for a
capability with an irreversible step (`step.risk === "risky"`), the `memo` input is reserved for the
job's `memo_key` (D5) and a client-supplied memo is `ReservedParamError`; a read-only capability (the
history lookup) keeps `memo` as an ordinary param. The worker (Step 6) injects credentials per tenant
from env and the memo from `memo_key`.

**Alternatives considered.** Store credentials encrypted in `jobs.params` (key management in scope,
and still credentials at rest in every row dump); store them and strip on read (a dump still holds
them); accept unknown keys (a stray `pwd` would be stored under a name nothing redacts); silently
overwrite a client memo (the client's value disappears without a word).

**Why.** Credentials must never land in artifacts, logs or storage (CLAUDE.md redaction rule); a queue
table is storage. Strict validation makes "the queue never stores a secret" checkable from the
capability's own declared inputs instead of from a deny-list of names.

**Date.** 2026-11-09

## D24: Approvals are bound to the artifact's content (SHA-256 of canonical JSON) as well as its version

(Step 6 reviewer decision, Part A. Closes REPO_NOTES known limitation 6.)

**Decision.** Every approval (manual `catalog approve` and auto-promotion) records `approvedDigest`:
SHA-256 (64 lowercase hex) of `canonicalJson(CapabilitySchema.parse(artifact))`. `canonicalJson`
(object keys sorted at every level by code unit, `undefined` dropped, no whitespace, array order
kept) already existed for the queue's `request_hash`; it moved to `src/artifact/canonical.ts` and is
re-exported from `enqueue.ts`. `checkApproval(capability, …)` now takes the artifact and computes the
digest itself (a caller cannot hand it a stale one). Order of checks: draft → refused; approved for
another version → refused (D15); a recorded digest that differs → refused, *even when the version
matches*: "artifact content changed since approval; re-approve", with both digests in the reason. A
status with no `approvedDigest` falls back to the version check alone and the reason says so
("grandfathered approval that records no approvedDigest … only the version was checked"). Runs record
their digest; the auto-promotion streak counts only runs of the same version **and** digest, and an
approval for other content is stale (runs are recorded, and can re-promote it).

The approval is about the **base** artifact, not the tenant-merged copy replay executes, so
`ReplayOptions` gains an additive, optional `approvalArtifact` (default: `capability`; must have the
same id and version, or replay throws before anything runs). `invokeCapability` and the CLI's
`replay`/`operator` pass the base they resolved overrides from.

**Backfill.** All five committed status files got `approvedDigest` from the current committed
artifacts, by `scripts/backfill-approval-digests.ts` (output: `evidence/step-06/approval-digest-
backfill.txt`, `RESULT: PASS`). The script adds only that field and refuses unless the approval names
the artifact's current version, the artifact file is clean, and git shows the commit that last
changed the artifact is an ancestor of the commit that last wrote the approval. For the three
grandfathered artifacts that is 034faf1 / 0a3b247 (2026-08-13, never edited since) before 954c4ad; for
the transfer pair, b9ecaa2 (Step 4) before the 1.1.0 re-approval dbc3648. So each digest records what
was actually approved, not merely what is on disk today.

**Tests.** `src/confidence/approval.test.ts` (digest match; same version, edited content → refused;
key order + tabs + CRLF → same digest, still allowed; missing digest → version fallback, still enforces
the version), `src/artifact/canonical.test.ts`, the digest cases in `store.test.ts`, a replay-level
refusal before any browser launches (`confidenceGate.test.ts`), and the guard test
`committedApprovals.test.ts`, which now also asserts `approvedDigest === capabilityDigest(artifact)`
for every committed artifact. Existing browser tests that replayed **port-relaxed copies** of the
artifacts against the committed `status/` had been passing only because approval ignored content;
they now approve exactly what they replay in a temp `statusDir` (or approve the relaxed base and pass
it as `approvalArtifact`, as the tenant flow does). None of them reads or writes `status/` any more.

**Alternatives considered.**
- *Hash the file bytes.* Breaks on formatting-only edits (CRLF vs LF checkouts, re-indentation), the
  reason D15 gave for not hashing. Canonical JSON of the validated artifact has neither problem.
- *Hash the raw parsed JSON (before Zod).* An unknown key that Zod strips would change the digest
  without changing behavior; hashing the validated object hashes exactly what replay runs.
- *Replace the version check with the digest.* The version is still the human-readable claim ("1.1.0
  is approved") and keeps the D15 reasons; the digest makes the claim exact. Both are checked.
- *Let callers pass a digest string.* A stale or wrong value could be passed; computing it inside the
  gate from the artifact removes that class of mistake.
- *Also cover tenant overrides in the digest.* Overrides change what a tenant's replay executes, but
  the reviewer's scope was the artifact; noted as an open question (REPO_NOTES limitation 6).

**Why.** An approval is a claim about specific, tested content. D15 caught an edit with a version
bump; this catches an edit without one, which is the easier mistake to make with hand-edited JSON, and
it does so without punishing formatting.

**Date.** 2026-11-09

## D25: How a run maps to a job state; anything that may have committed is parked, never retried

(Step 6, plan section 2; reviewer decisions B2 and B3.)

**Decision.** One pure function, `jobOutcomeFor` (`src/worker/outcome.ts`), maps how a run ended to
the job's next state. A preflight in `runJob` first checks that the job can run at all (capability
exists, params valid with the tenant's credentials injected, tenant override readable, entry URL
allowed); a refusal is `failed` / `invalid_job` at once, without a browser and without spending
retries. Then: `success` → `succeeded`; `business_outcome` → `business_outcome`, never retried
(D21); `needs_human` (including the run-time approval gate's refusal) → `needs_human`; `failure`
without `commitUncertain` → `queued` again while attempts are left (lease cleared, attempt counted),
else `failed`; a throw or shutdown abort before `onIrreversible.before` ran → the same retry rule
(`aborted` when exhausted by aborts). **Any result carrying `commitUncertain`, and any throw or
abort after `onIrreversible.before` ran, → `needs_human` with `outcome = 'commit_uncertain'`, never
retried.** That includes a `needs_human` carrying `commitUncertain` (not producible without an
escalation controller today; handled defensively so Day 2's sweep of `outcome = 'commit_uncertain'`
finds every such job). Completion is one fenced transaction (`src/worker/complete.ts`); 0 rows →
nothing is written to `jobs` and the attempt is marked `lease_lost`.

**Alternatives considered.** For `commit_uncertain`: retry (the one thing that can duplicate a
transfer); leave the job `running` for Day-2 recovery (it would hold its tenant slot and look like a
hung worker to the Day-1 exit check); `failed` (says "didn't happen", which may be false);
`business_outcome` (says "the bank refused", which may be false after a write-then-error). For
invalid jobs: let them fail through replay and burn three attempts.

**Why.** `needs_human` is terminal, frees the slot, and says what is true: someone (or Day 2's
verify, reading the bank's history by `memo_key`) must decide. Tested row by row
(`outcome.test.ts`) and end to end (`faults.db.test.ts`: `errors/after-write` → 1 ledger row,
attempt 1, `commit_uncertain`, no second attempt).

**Date.** 2026-11-09

## D26: In Docker, workers reach the bank through an in-container TCP forwarder

(Reviewer decision B1, plan open question 1.)

**Decision.** With `ROTE_BANK_FORWARD=bank:4100`, the worker entrypoint (`src/worker/main.ts`)
starts `startTcpForwarder` (`src/worker/bankForward.ts`, `node:net` only, half-close aware) on
`127.0.0.1:4100` → `bank:4100` **before** the worker. Chromium keeps talking to
`http://localhost:4100`, so every artifact, override, approval (version and digest) and the policy
allowlist stay byte-identical. Tested: 1 MiB both ways with a half-close, HTTP bodies intact, an
unreachable target closes the client, `close()` drops open connections.

**Alternatives considered.** `network_mode: "service:bank"` (no code, but every worker shares the
bank's network namespace, so Day-3 per-worker metrics ports would collide, and a bank restart breaks
every worker); making the bank origin configurable in the artifacts (edits all five artifacts:
version bumps, re-approvals, a looser allowlist anchor); socat (an extra package in the image).

**Why.** It is the only option that changes nothing that was approved. **In a real deployment the bank
origin would be per-environment configuration** (`entryUrlPattern` plus the per-tenant overrides'
`entryUrl`, approved per environment), not a forwarder; the forwarder exists to keep this demo's
approved artifacts byte-identical. A side effect Day 2 can use: pausing a worker container also
pauses its path to the bank.

**Date.** 2026-11-09

## D27: The async API: strict body, approval at enqueue and at run time, tenant-scoped reads (not auth)

(Plan section 4; reviewer decisions B4, B5, B7.)

**Decision.** `POST /capabilities/:id/invoke?mode=async` with `Idempotency-Key` (1..255) and a body
of exactly `{tenant, params}`: any other key (`approveRisky`, `approveUnattended`, `entryUrl`, ...)
is 400, because async jobs never take run-time approvals or targets from the client. Order: 404
unknown capability → 400 params (credentials named, never echoed; reserved memo; strict schema) →
**422 if the capability is not approved for its current version and content** → enqueue: 201 new
(with `Location`), 200 same tenant + key + request, 409 same key with a different request, 404
unknown tenant (FK), 503 + `Retry-After: 2` when Postgres is unreachable. The worker's run-time check
stays the authoritative one (an approval can change between enqueue and run). `GET
/jobs/:id?tenant=` requires the tenant and answers 404 for another tenant's job, exactly as for a
missing one. `?mode=async` on an app without a queue is 501, never silently run synchronously. Sync
mode is unchanged.

**Alternatives considered.** Run-time approval check only (a job certain to end `needs_human` would be
accepted); ignoring unknown body keys (a client could believe `approveRisky: false` was honored);
`GET /jobs/:id` without scoping (any caller could read any job by id).

**Why.** Fail fast where the answer is already known, and keep every authority decision on the server.
**The `?tenant=` scoping is not authentication**: the tenant is whatever the caller says. The project
has no auth, by scope; the scoping only stops one tenant reading another's job by id (stated in the
README).

**Date.** 2026-11-09

## D28: One image for worker, API and bank; compiled JS; pinned Playwright; one bank container

(Plan section 5; reviewer decision B6.)

**Decision.** A multi-stage `Dockerfile` on `mcr.microsoft.com/playwright:v1.62.1-noble` (the repo's
Playwright version, `ARG PLAYWRIGHT_VERSION`, re-checked by the worker at startup), building `dist/`
with `tsc`, installing production dependencies only in the runtime stage, running as `pwuser`.
Compose runs the same image as `bank` (exactly one container, never scaled, `restart: "no"`: its
in-memory ledger is the source of truth), `api` (`catalog serve --queue`, migrates at startup under
the advisory lock) and `worker` (`replicas: ${ROTE_WORKERS:-4}`, `init: true`, `stop_grace_period:
45s`, `mem_limit: 700m`, `restart: "no"`). Every published port is bound to 127.0.0.1. Credentials
come in through the environment with empty defaults, so `docker compose up -d postgres` never needs
them; the worker refuses to start, naming the missing variable.

**Alternatives considered.** Separate images per service (three builds of the same code); `tsx` at
runtime (a dev dependency, slower start); `restart: on-failure` for workers in Step 6 (would hide a
dead worker; the reviewer asked for dead workers to show up as lost jobs).

**Why.** One build, one set of dependencies, and the browser in the image matches the npm package by
construction. `mem_limit` makes an out-of-memory kill visible as `OOMKilled: true` instead of being
mistaken for a chaos kill (D9).

**Date.** 2026-11-09

**Amendment (Step 12c, 2026-12-08): the pin is checked before an image is built.** Playwright is now 1.65.1
(`mcr.microsoft.com/playwright:v1.65.1-noble`, Node 26 inside).
- **Before this,** the only guard was the worker's startup check (`src/worker/playwrightVersion.ts`). A bump that
  forgot the `Dockerfile` would build an image fine and fail only when a worker started in it. The Day-1 exit script
  also repeated the tag as a literal.
- **Now:**
  - `scripts/lib/playwrightPin.ts` compares the `Dockerfile`'s `ARG PLAYWRIGHT_VERSION` default with the lockfile's
    `playwright` and `playwright-core`.
  - `npm run check:playwright-pin` runs it. CI's `test` job runs it right after `npm ci`, before the browser install.
  - `scripts/lib/playwrightPin.test.ts` runs the same comparison on the repo's own files, so `npm test` catches a
    mismatch locally.
  - The Day-1 script reads the tag through the same helper.
- **Alternatives considered:**
  - **Derive the `Dockerfile`'s ARG from the lockfile at build time** (a build script that passes `--build-arg`):
    Compose and CI build with plain `docker build`, so every caller would need the wrapper.
  - **A Renovate/Dependabot group** that moves both: a bot with write access, still D35's open decision.
  - **Check only in CI:** a local `npm test` would pass with the mismatch.
- **Why:** the mismatch is cheap to detect from two files and expensive to find inside a container. The check shows
  it before anything is built.
- The check was shown to fail (`evidence/step-12c/pin-check-red.txt`) before the bump, on 1.62.1.

## D29: Workers run with approveRisky, on the authority of the capability's approval

(Reviewer decision B2.)

**Decision.** `runJob` calls `invokeCapability` with `approveRisky: true` and never sets
`approveUnattended`. The authority for clicking Submit unattended is the capability's approval for its
exact version and content (D15, D24), which `runReplay` re-checks on every run and refuses with
`needs_human` otherwise (tested: a stale approval → `needs_human`, 0 ledger rows). Workers read
credentials per tenant from `ROTE_CRED_<TENANT>_<INPUT>` (at least 4 characters, checked at startup
for every tenant × every redact input of every committed capability), and every credential value is
replaced by `[REDACTED]` in any error text the worker stores or logs.

**Alternatives considered.** A per-job approval flag stored on the job (a client could set it); a
separate allowlist of "fleet-runnable" capabilities (a second approval system next to `status/`).

**Why.** One approval system. Until Day 2 there is no commit intent, so a worker that dies after
Submit cannot be recovered: Step 6 runs no chaos, and a dead worker's job stays `running` and is
reported as lost by the exit check, never papered over.

**Date.** 2026-11-09

## D30: Approvals also cover tenant overrides, by digest, per tenant

(Step 7 reviewer decision A1. Closes the "still open" part of REPO_NOTES known limitation 6.)

**Decision.** Every approval also records `approvedOverrideDigests`: tenantId → SHA-256 of the
canonical JSON of the schema-validated override (`tenantOverrideDigest`, `src/tenant/digest.ts`;
same canonicalization as D24), for every `overrides/<capabilityId>.<tenantId>.json` of that
capability (`tenantOverrideDigests`; a file whose name and content name different tenants is an
error). `catalog approve` records them (`approvalKeyWithOverrides`). A tenant run passes the override
it applied to replay as the additive `ReplayOptions.approvalOverride` (`invokeCapability`, the CLI's
`replay`/`operator --tenant`), and `checkApproval` refuses, after the version and content checks:
- the tenant is not in the map: "tenant override for "<t>" exists but was not approved (the approval
  covers: …)";
- its digest differs: "tenant override for "<t>" changed since approval; re-approve", with both
  digests.
Other tenants' runs are decided by their own files, so one edited override stops one tenant. A status
with **no map** is grandfathered: allowed, and the reason says the override was not checked. An
approval written **without** overrides (auto-promotion, which knows only the base artifact, or a
caller using `approvalKey`) records `{}`, so it approves no override: tenant runs are refused until a
`catalog approve` names them (fail closed). **Reviewer decision (2026-11-11, Step 8 A4):** auto-promotion
approving no overrides (`{}`) is correct and intended; it is not a gap to close. `isApprovalCurrent` compares the override map only when
the key names one, so the catalog listing and the run recorder still ask only about the base. The
async API's enqueue-time 422 check (D27) loads the tenant's override too (only for a plain tenant
name, never building a path from anything else; a missing file is left to the worker's preflight).

**Backfill.** `scripts/backfill-approval-override-digests.ts` (output
`evidence/step-07/approval-override-backfill.txt`, `RESULT: PASS`) adds only the map, and only where
git shows every override of the capability unchanged since the approval: the approval commit is the
one that introduced the status file's current `approvedAt` (`git log -S`, so the D24 digest backfill,
a later metadata write, does not count as the approval), and each override's last change must be its
ancestor with no uncommitted edits. All nine committed overrides passed (member-lookup's three:
515b032/4fd7661 before the approval d05edca; the transfer pair's six: 776c86b before dbc3648); the two
`open-sub-account*` capabilities have no override files and got `{}`.

**Tests.** `src/tenant/digest.test.ts` (formatting-only changes keep the digest, value changes don't;
capability ids that are prefixes of others; name/content mismatch); `src/confidence/overrideApproval.test.ts`
(every approved tenant allowed; one override edited → refused for that tenant only, the other two and
the base unaffected; a never-approved override refused; re-approval restores it; grandfathered map;
`{}` from a base-only approval; through `invokeCapability` the refusal is `needs_human` before any
browser); `asyncApi.db.test.ts` (422 for the edited tenant, 201 for another); the guard test
`committedApprovals.test.ts` now asserts that each committed approval's map equals the digests of the
committed override files, and that every tenant's gate decision says the override digest matches.

**Alternatives considered.**
- *One digest over the artifact plus all its overrides.* Simpler to store, but an edit to tenant-b's
  override would stop tenants a and c too, and the refusal could not say which file changed.
- *Fold each override into a per-tenant effective-artifact digest.* Hashes what replay executes, but
  the approval could no longer be checked for a base run, and the reason could not separate "the
  artifact changed" from "the override changed".
- *Grandfather an approval written without overrides* (leave the map absent). Auto-promotion would
  then silently produce approvals that check no override at all; failing closed costs one
  `catalog approve`.
- *Check overrides only at enqueue.* The run-time check stays authoritative (an override can change
  between enqueue and run), as for the artifact (D27).

**Why.** An override is executable content: it replaces locators (and can replace the success
condition and entry URL) for one tenant. D24 made an approval a claim about specific content; without
the overrides it was a claim about the base only, while tenant runs executed something else.

**Date.** 2026-11-11

## D31: Browser test files run in their own vitest project, at most 3 at a time; test servers never take a blocked port

(Step 7 reviewer decisions A2 / open question 4.)

**Decision.** `vitest.config.ts` defines two projects. **`unit-db`**: every test file that does not
launch Chromium, at vitest's default parallelism (CPUs − 1). **`browser`**: the 11 files listed in
`vitest.browser-files.ts`, `maxWorkers: 3`, run as a second group (vitest requires a distinct
`sequence.groupOrder` for projects with different `maxWorkers`, so the groups run one after the
other). `ROTE_BROWSER_TEST_WORKERS` overrides the cap for measuring. A guard test
(`src/testing/browserProject.test.ts`) fails if a test file that launches a browser (calls
`chromium.launch` / `WebSurface.launch`, uses the worker test env, or replays against the in-process
mock bank) is missing from the list, or a listed file isn't one. `npm test` / `npm run test:unit` are
unchanged commands.

Also, found while proving this: `server.listen(0)` can return a port Chromium refuses
(`net::ERR_UNSAFE_PORT`; a run got 2049) and Node's `fetch` refuses the same "bad ports".
`src/testing/listen.ts` `listenOnSafePort()` re-listens until the port is on neither list; every test
server reached by Chromium or `fetch` uses it (`evidence/step-07/flakes.md`).

**Measurement** (`evidence/step-07/flake-cap/`; `scripts/measure-test-run.ps1` samples every
Playwright Chromium process every 500 ms during one full run, so these runs carry the sampler's
overhead and compare with each other, not with unsampled runs):

| Browser cap | Wall (s) | Peak Chromium processes | Peak Chromium working set |
| --- | --- | --- | --- |
| none (before) | 117.7 | 28 | 1965 MB |
| 2 | 124.9 | 11 | 714 MB |
| **3** | **108.8** | **15** | **1098 MB** |
| 4 | 102.3 | 19 | 1378 MB |

Rule: the smallest cap whose run is no slower than the uncapped one. 3 qualifies and roughly halves
peak Chromium memory; 2 is slower. (The suite grew by 2 files between these runs as Step 7 tests were
written; the browser project was the same 11 files in each.) Proof: 10 unsampled full runs at the
chosen cap, all logs kept: **10 of 10 passed**, 378/378, no resource or port error in any log. Duration
before vs after, as an interleaved A/B on one commit with nothing else running (`ab/`): uncapped mean
**94.3 s**, capped **84.4 s**, faster in every round (the 10 proof runs themselves averaged 99.9 s
while the builder was editing, so they are not used as the "after" figure; README of
`evidence/step-07/flake-cap/`).

**Alternatives considered.**
- *Global `maxWorkers` (or `--no-file-parallelism`).* Also slows the ~28 unit/DB files that never
  start a browser; the reviewer asked for full parallelism there.
- *`maxConcurrency`.* Limits concurrent tests *inside* a file, not concurrent files; each browser file
  already runs its tests serially, so it would change nothing.
- *Retrying failed browser tests (`retry: n`).* Hides the flake instead of removing its cause.
- *A shared Chromium for all test files (globalSetup).* Fewer processes, but every file would share
  one browser's fate and its contexts; a larger change to every browser test.
- *Rename the browser files (`*.browser.test.ts`) and select by glob.* Clearer, but churns 11 files'
  history; the explicit list plus its guard test gives the same safety.

**Why.** The Step-6 flake was `net::ERR_INSUFFICIENT_RESOURCES` from up to 7 Chromium-launching files
at once on one 8 GB host (28 Chromium processes, ~2 GB). Capping only those files removes the
pressure where it comes from and costs nothing measurable in wall time, because unit and DB files keep
every core and the browser files were contending with each other anyway.

**Date.** 2026-11-11

**Amendment (2026-11-11, Step 8 reviewer decision A2).** `vitest.uncapped.config.ts` (the pre-D31
one-project configuration, kept only for the A/B) is deleted: a second vitest config at the repo root
is one more thing to keep in step with the real one, for a measurement already taken. To reproduce the
A/B, check out the commit it was measured on, which still has the file: `git switch --detach b9bc8da`,
then `powershell -File scripts/ab-timing.ps1 -Out <dir> -Rounds 3`, then `git switch -`. The script now
refuses with that instruction when the file is absent. Alternative considered: keep the file (it costs
nothing at run time, but it is dead configuration on every later commit).

## D32: The ledger oracle: one module, one verdict table, DUPLICATE dominates, ORPHAN as the reverse check

(Step 7 plan section 1; drafted there as D30, renumbered because Part A came first.)

**Decision.** `src/oracle/ledger.ts` `checkLedger({jobs, ledger, drainTimedOut})` is pure and is the
only definition of "0 duplicates, 0 lost": the Day-1 exit, chaos, the crash-point matrix and `rote
oracle check` all call it. Per job, the ledger rows whose memo is its `memo_key`: 2+ → **DUPLICATE**
whatever the state (checked first, so a duplicated job that is also lost reports the worse finding);
1 row of another tenant → **MISMATCH**; `succeeded` needs exactly 1 row whose id is
`result.outputs.confirmationRef` (0 → **MISSING_COMMIT**, another id → **MISMATCH**); `failed` and
`business_outcome` need 0 (1 → **UNRECORDED_COMMIT**); `needs_human` may have 0 or 1 and is listed
with its outcome and row count; a non-terminal job is **LOST** after the drain timed out (with its row
count, so "lost after commit" is visible) and **PENDING** before it (the oracle ran too early; also a
failure). Every row whose memo matches no job is an **ORPHAN** (harnesses reset the ledger first). The
report ends in exactly `RESULT: PASS` or `RESULT: FAIL`. `src/oracle/collect.ts` reads jobs from
Postgres and `GET /control/ledger`, both Zod-parsed; an asked-for job id that is missing is an error,
not a skip. CLI: `rote oracle check [--database-url] [--bank] [--job-ids file] [--drain-timed-out]
[--out dir]`, exit 0 PASS / 1 FAIL / 2 could not run.

**One deviation from the plan's table, stricter:** the plan listed `business_outcome` with "0 or 1
rows: ok", next to `needs_human`. A job can only end `business_outcome` when the bank refused and no
commit was uncertain (a refusal seen after Submit carries `commitUncertain` and is parked as
`needs_human`, D25; Day 2 verifies it, step-08 section 5). So a `business_outcome` job with a ledger
row means money moved while the job says it was refused: the oracle reports UNRECORDED_COMMIT, as for
`failed`. Raised in the handoff for the reviewer. **Reviewer decision (2026-11-11, Step 8 A4): it stays
strict.** Day 2 keeps it consistent: Step 9's verify ends `business_outcome` only after two 0-match
lookups (`not_committed_final`), and a refusal with a matching row becomes `succeeded` / `already_done`,
so a correct fleet never produces `business_outcome` with a row.

**Alternatives considered.** Keep each harness's own checks (the Day-1 exit had them inline): three
copies would drift. Judge by `job_attempts` or worker logs: the brief says correctness is judged only
by the bank's ledger. Treat a non-terminal job before the drain as ok: a harness bug could then report
PASS for a run it never waited for.

**Why.** The verdicts are the brief's ledger check made exact, plus the three ways a run can be wrong
that the brief's list leaves implicit: a commit the job denies, a reference that points at the wrong
row, a row nobody owns.

**Date.** 2026-11-11

## D33: Chaos is seeded on the schedule, not the interleaving; the harness is the supervisor

(Step 7 plan section 2; reviewer decision B1. Drafted as D31.)

**Decision.** `src/chaos/schedule.ts` builds the whole schedule from the seed with mulberry32 before
anything runs: kill times (gaps uniform in 5–15 s over `--duration`, default 150 s), victims (replica
1..N), one `docker pause` of 45 s at a seeded time and replica. Draw order is fixed (the pause first),
so the seed alone reproduces the schedule. A kill drawn for the replica being paused (from the restart
delay before the pause to its end), or for a replica still down, goes to the next replica that is up,
and the redirect is recorded. `scripts/chaos.ts` prints and saves the seed and the schedule first,
resets the queue tables and the bank ledger, enqueues `--jobs` (100) through the API, executes the
schedule with `docker kill --signal=KILL` / `docker pause` / `docker unpause`, records before each kill
or pause which jobs the victim holds (`lease_owner` starts with the container's hostname), restarts
each killed replica with `docker start` after 2 s (Compose keeps `restart: "no"`: the harness is the
supervisor, so every restart is in its event log), never touches Postgres or the bank, drains until
every job is terminal or `--drain-timeout` passes (default 10 min; the committed Day-1 run uses 3 min,
reviewer decision B1), and judges with the oracle (D32). Evidence: the seed, the schedule, the events,
the oracle report, jobs, attempts, the ledger, `docker stats`, compose logs, `docker inspect` of the
workers (OOM attribution, D9) and a credential grep. Workers, API and bank are stopped at the end
(8 GB laptop) unless `--keep-up`.

**Alternatives considered.** Random decisions at run time (not reproducible); seeding the job order as
well (the interleaving still depends on container start-up and Chromium timing, so it would promise a
reproducibility it can't deliver); Compose `restart: on-failure` as the supervisor (restarts would be
invisible in the harness's events, and a crash loop would hide); `kill -9` of the node process inside
the container (leaves Chromium and tini running; `docker kill` is a real container death).

**Why.** A failing chaos seed must be re-runnable with the same kills at the same times, and every lost
job must be attributable to the kill that orphaned it. Saying plainly that the seed does not fix the
interleaving keeps the claim honest.

**Date.** 2026-11-11

## D34: Crash points through an additive `onStep` hook and a doubly gated fault flag; self-SIGKILL in a child process

(Step 7 plan section 3. Drafted as D32.)

**Decision.** `ReplayOptions.onStep?: { after(step, index) }` (optional; absent = no change at any call
site) runs after a step completed normally (its checkpoint passed, or it had none and no error), on
the main path only (not after a human "skip"). A throw from it is handled like an `onIrreversible`
hook error: `runReplay` closes the context and rejects with that error, unwrapped, even after the
irreversible step (D11). `invokeCapability` passes it through. The worker reads `ROTE_FAULT=<point>`
once at start (`src/worker/fault.ts`) and **refuses to start** unless `ROTE_FAULT_ENABLE=1` is also set
(it also refuses `ROTE_FAULT_ENABLE` without a point, and any unknown point). At its point the worker
writes one line to stderr synchronously (`ROTE_FAULT firing at <point>`) and calls
`process.kill(process.pid, "SIGKILL")`: no cleanup, no `finally`, no completion. Points:
`after-dequeue` (lease taken, before any browser work), `after-step-NN` (`onStep.after`),
`before-submit` (`onIrreversible.before`), `after-submit` (`onIrreversible.after`: the bank has
answered), `before-complete` (outcome computed, completion not started), `after-complete`.
`scripts/crash-matrix.ts` runs each point in isolation: a fresh test schema, a fresh in-process bank on
:4100, one job, the faulty worker as a child process, a check that it died at that point, then a clean
worker and the oracle.

**Alternatives considered.** Throwing an exception at the point (cleanup code and `finally` blocks would
run, which a real crash never does); killing the worker from outside at a guessed time (not
deterministic); a fault flag read per job from the database (any client could then set it); a single
environment variable (one stray variable in a deployment would make it kill itself).

**Why.** A crash point must behave exactly like a crash and fire exactly where named, every time. The
hook keeps replay unforked; the double gate keeps the mechanism out of real deployments.

**Date.** 2026-11-11

## D35: CI: GitHub Actions; Node 22 with a postgres:17 service; Node 25 unit tests; a separate image build

(Step 7 plan section 4; reviewer decisions B2, B3 and A3. Drafted as D33.)

**Decision.** `.github/workflows/ci.yml`, on every push and pull request to `main` and `fleet/**`,
three jobs. **test**: ubuntu-24.04, Node 22 LTS, a `postgres:17` service on 55432 with a health check,
`npm ci`, `npx playwright install --with-deps chromium` (the version from the lockfile printed first),
`npm run typecheck`, `npm test` through `tee`, the full log uploaded as an artifact on every run, pass
or fail. **unit-node25**: Node 25, the builder's local Node, running the `unit-db` project without the
`*.db.test.ts` files (no browser, no Postgres; about a minute, so cheap per decision B3). **docker**:
Buildx and `docker/build-push-action` with `push: false` and the GitHub Actions cache, so a broken
Dockerfile fails fast on every push. `package.json` `engines.node` is `>=22`. `npm run typecheck`
(`tsconfig.typecheck.json`) covers every file including tests, `scripts/` and the vitest config, which
the build config excludes; CI runs it, so the two errors fixed in A3 cannot come back unseen. A README
badge for `fleet/day-1`. Not in CI: the Day-1 exit, chaos and the crash-point matrix (they need the
Compose stack or minutes of wall time; committed evidence instead); the matrix joins CI once it is
green (Day 2).

**Alternatives considered.** Node 25 for the whole suite (not an LTS line; the builder keeps it
locally); Postgres 16 (Compose pins 17 and a test asserts it); the image build only on `main` (the
plan's first proposal; the reviewer wants every push, minutes being free on a public repo); pushing the
image to a registry (nothing consumes it yet).

**Why.** The suite is the gate for every commit; CI makes it the gate for every push, on a clean Linux
machine where the crash tests' `SIGKILL` is a real signal.

**Amendment (2026-11-11, found by CI's first run).** unit-node25 failed on its first run: the DB files
ran with no Postgres. With vitest projects (D31), a CLI `--exclude` does not reach a project's own
`exclude` list, so `vitest run --exclude "**/*.db.test.ts"`, which is both this job's command and
`npm run test:unit`, had silently kept the DB files since D31 (unseen locally because Postgres was
always up). Now `vitest.config.ts` drops `*.db.test.ts` from both projects when `npm_lifecycle_event`
is `test:unit` (npm sets it, on every OS) or `ROTE_SKIP_DB_TESTS=1` (the CI job). Guarded by
`src/testing/unitScript.test.ts`, which lists the files vitest would run in each mode in a child
process. Alternative considered: `cross-env` in the npm script (a new dependency, which needs its own
reviewed step).

**Amendment (2026-11-11, Step 8 reviewer decision A1): actions pinned by commit SHA, on node24.** Every
run carried the warning "Node.js 20 is deprecated. The following actions target Node.js 20 but are being
forced to run on Node.js 24" for `checkout@v4`, `setup-node@v4`, `upload-artifact@v4`,
`setup-buildx-action@v3` and `build-push-action@v6`. Each is now the current major whose `action.yml`
says `runs.using: node24` (checked with `gh` against each repository's releases and the tag's own
`action.yml`), pinned by the full commit SHA the tag points at (an annotated tag dereferenced to its
commit), with the release in a trailing comment: checkout v7.0.1 `3d3c42e…`, setup-node v7.1.0
`949feb2…`, upload-artifact v7.0.2 `cf430e0…`, setup-buildx-action v4.4.1 `f87e599…`, build-push-action
v7.4.0 `c3c9e26…`. The release notes between the old and new majors were read for breaking changes;
none touches this workflow (setup-node v5+ caches automatically, and we already set `cache: npm`;
checkout v6 stores the persisted token in a separate file; upload-artifact v7 adds an opt-in unzipped
upload; the Docker actions drop inputs and env vars we never set). Alternatives considered: pin by tag
(`@v7`; a tag can be moved to other code, a SHA cannot); Dependabot to keep the pins fresh (a new bot
with write access to PRs, out of this step's scope; noted for the dependency step after Day 2).

**Amendment (2026-11-11, Step 8 reviewer decision A3): a report-only crash-matrix job.** A fourth job,
**crash-matrix**, runs `npm run crash-matrix -- --lease-seconds 5 …` on ubuntu-24.04 with its own
`postgres:17` service, so the matrix runs on Linux with real signals (the fault worker's `SIGKILL`
shows up as `signal SIGKILL`, not Windows' `exit 1`) on every push. `continue-on-error: true`: a red
matrix does not fail the workflow while Day 2 is being built; `matrix.md` goes to the job summary and
the whole report (per-point logs, jobs, ledgers, oracle reports) is uploaded as the
`crash-matrix-report` artifact on every run. Step 10 removes `continue-on-error` and makes the job
required. Alternatives considered: wait for Step 10 to add it (the first Linux run would then also be
the gating one); run it only on `main` (Day 2 is built on `fleet/day-1`).

**Amendment (2026-12-09, Step 13b; step-13.md reviewer decision 9): `test` on Node 26, `unit-node22` on the engines
minimum.**
- **Context.** Since Playwright 1.65 (Step 12c) the worker image ships Node 26 (v26.13.1). CI tested on 22 and 25, so
  the Node every worker runs was tested nowhere but in chaos.
- **Decision.**
  - The required **`test`** job runs on **Node 26**. It keeps its name, so branch protection's four required checks
    (`test`, `docker`, `crash-matrix`, `mutation-check`) are unchanged.
  - **`unit-node25` becomes `unit-node22`**: the same pure unit tests (`unit-db` without the DB files), on Node 22,
    `engines.node`'s minimum. It is not a required check, as before.
  - `crash-matrix` and `mutation-check` stay on Node 22. Their child workers run under the same Node as the job.
- **Alternatives considered:**
  - a third Node job (26 for `test`, plus 22 and 25): 25 is no LTS and the builder's laptop already runs it;
  - Node 26 in every job: then nothing in CI would run the engines minimum through the matrix;
  - renaming `test` to `test-node26`: branch protection names its checks, so a rename would need a settings change
    outside the repo.

**Amendment (2026-12-09, Step 13c; step-13.md "Reviewer decisions on 13b", decision 5): `crash-matrix` and
`mutation-check` on Node 26 too.**
- **Decision.**
  - Both required jobs move to Node 26, keeping their names, so the four required checks are unchanged. Each prints
    `node --version` as a step.
  - The manual `crash-matrix-telemetry-dead` workflow (D66) moves with `crash-matrix`. It runs the same matrix and
    should test the same Node.
  - `unit-node22` stays: the engines minimum is still tested somewhere.
- **Why.** The child workers of the matrix and the mutation check run under the job's Node. On 22 they tested a Node
  that no worker image ships since Step 12c.
- **Alternatives considered:**
  - leaving the telemetry-dead workflow on 22: it would then judge the dead-collector case on a different Node from
    the matrix it is compared with;
  - a Node matrix (22 and 26) for the crash matrix: twice the CI minutes, for a Node no worker runs.

## D36: A 30 s lease kept alive by a 10 s heartbeat that never revives an expired lease; a lost lease aborts the run and writes nothing to `jobs`

(Step 8, plan section 2; reviewer decision 2.)

**Decision.** `ROTE_LEASE_SECONDS=30`, `ROTE_HEARTBEAT_SECONDS=10` (Compose and the worker's defaults;
Step 6's 300 s existed only because there was no heartbeat). The worker refuses to start unless
`heartbeat * 2 < lease`, so one missed beat never loses a lease by itself. T2 (`src/worker/heartbeat.ts`)
is one autocommit `UPDATE … SET lease_expires_at = now() + lease WHERE id, fencing_token, lease_owner, an
active state AND lease_expires_at > now()`: it extends only a lease that is still alive by the database's
clock (D22); an expired lease is recovery's, even if nobody has recovered it yet. 0 rows → the heartbeat
stops and aborts the job's `AbortController` with a `LeaseLostError`; `runReplay` closes the context and
rejects with it (D11); the worker writes **nothing** to `jobs` and marks only its own attempt row
`lease_lost`, keeping any note recovery wrote first (`… [recovery had recorded: …]`), because the worker
was alive and `crashed` would be the wrong label. A transient DB error is retried at the next beat
(three misses = the lease is gone); a non-transient one gives the job up the same way (a heartbeat that
cannot run cannot keep the lease). The heartbeat stops before T4. A run that *returned* before the abort
landed still goes through the fenced T4 (its result is real information; T4 decides).

**Alternatives considered.** Extend whenever the token matches (the brief's wording): a worker back
from a long Postgres outage would revive a lease that recovery is entitled to take, and the moment of
"expired" would depend on who reached Postgres first. Let the aborted run complete through T4 anyway:
safe (T4 is fenced and `jobOutcomeFor` is conservative) but it writes into a job that is recovery's by
then. A worker-side deadline timer as a second abort source: uses the worker's clock (D22).

**Why.** A lease only means something if it ends on one clock and stays ended. Aborting on the first
0-row beat closes the browser context while a zombie's next action is most likely still pending, which
is the cheapest protection the zombie case has (plan section 6).

**Date.** 2026-11-11

## D37: The commit intent is one fenced transaction right before the Submit; only a FencingError means "not written"; T4 accepts `committing` through `completionAllowed`

(Step 8, plan section 3.)

**Decision.** T3 (`src/worker/intent.ts`) runs in `onIrreversible.before` (seam 1): `UPDATE jobs SET
state = 'committing', commit_intent_at = now(), lease_expires_at = now() + lease WHERE id, token, owner,
state = 'running' AND lease_expires_at > now()`, then `UPDATE job_attempts SET commit_intent_at = now()`,
one transaction. 0 rows → `FencingError`; the hook throws; the Submit is never clicked. **Only a
committed T3 lets the click happen.** `runJob` records `irreversibleStarted` from T3's outcome: a
`FencingError` (definitely not written) leaves it false, so the run is retried like any failure before
Submit (its T4 is fenced out, unless the lease merely expired with nobody recovering, in which case the
worker's own requeue is the truth and is recorded); any other error (the COMMIT failed or its result is
unknown) sets it, so the attempt is treated as "may have committed" (needs_human in Step 8) even though
no click went out. T4 is widened from `state = 'running'` to `(state = 'running' OR (state =
'committing' AND $4 IN ('succeeded','needs_human')))`, which is `completionAllowed`
(`src/fleet/stateMachine.ts`) in SQL: not even a buggy caller can requeue or fail a job past its intent.
T4 still does not check expiry (an unrecovered holder is the only one who ran the job).

**Alternatives considered.** Write the intent and the state change in separate transactions (a crash
between them leaves a row that says less than the truth); treat every T3 error as "not written" (a
COMMIT whose result is unknown may have landed, and the job would then be retried past an intent); treat
a `FencingError` as "may have committed" (it provably did not, and parking it costs a human).

**Why.** The brief's rule: *a job is only ever retried blindly if it crashed before its commit intent was
saved.* That needs the intent to be durable before the click and exactly as fenced as the lease.

**Date.** 2026-11-11

## D38: Recovery runs in every worker's loop, one transaction per job; every transition bumps the token; Step 8 parks an expired `committing` job as needs_human

(Step 8, plan section 4; reviewer decision 3.)

**Decision.** Seam 4 (`beforeDequeue`) runs `createRecoverySweep` (`src/worker/recover.ts`) before every
dequeue: up to 10 expired jobs per iteration, each in its own transaction: claim the earliest-expired
active lease `FOR UPDATE SKIP LOCKED` (served by the partial index `jobs_lease_expiry`, 0002), decide with
the pure `recoveryAction` (T6.1 `running` with attempts left → `queued`; T6.2 `running` on its last
attempt → `failed` / `lease_expired`, never `queued`, D21; T6.3 `committing` → `needs_human` /
`commit_uncertain`, the Step 8 interim until Step 9's verify; `verifying`, unreachable in Step 8, is
escalated too), execute it with one parameterized `UPDATE` that also sets `fencing_token + 1` and clears
the lease, fenced on the claimed token and state and re-checking `lease_expires_at < now()`, and close the
dead holder's open attempt row as `crashed` ("lease expired in <state>; recovered by <w> (T6.x kind)").
A transient DB error is logged and the loop carries on to dequeue; any other error stops the worker
loudly. A requeue's next dequeue bumps the token again (tokens 1 → 2 → 3).

**Alternatives considered.** A separate reaper process (one more thing to supervise; a dead reaper
silently stops recovery for everyone); bump the token only where a new holder is assigned (then "the
token changed" would not always mean "the old holder is fenced", and every fence would need a state
check too); requeue an expired `committing` job (the one thing that can duplicate a transfer without
verify); recover without `SKIP LOCKED` (recoverers queue behind each other on the same row).

**Why.** Every worker recovering a little before every dequeue keeps recovery as available as the fleet
itself, and bounds how long a dead worker's job holds its tenant slot to one poll past expiry. With the
token bumped by every transition, every fenced statement (T2, T3, T4) can trust the token alone.
Tested: every row of the table, 8 concurrent recoverers over 50 expired jobs (each recovered exactly
once), the model-vs-real test (D39).

**Date.** 2026-11-11

## D39: Every decision is a pure function; the SQL is mirrored by a pure model; property tests on the model, and a model-vs-real test that runs the same commands against Postgres

(Step 8, plan section 7; reviewer additions R1 and R2.)

**Decision.** `src/fleet/stateMachine.ts` holds `jobOutcomeFor` (moved from `src/worker/outcome.ts`),
`completionAllowed` (T4's guard) and `recoveryAction` (T6); Step 9 adds `verifyDecision`. The worker
calls them; the SQL repeats their guards and decides nothing alone. `src/fleet/model.ts` mirrors each
statement (dequeue, T2, T3, T4 with the D21 CHECK, T6) as a pure function on a database-clock number.
Two kinds of tests use it:
- **Pure-model properties** (`stateMachine.property.test.ts`, fast-check 4.10.2, a new devDependency):
  one job, a bank ledger, three workers that crash, restart, freeze and wake (heartbeat first, or the
  zombie acting first), the clock; 10 000 seeded sequences per property, each ending in the same drain
  (everyone wakes, every lease passes, clean workers run to quiescence), invariants checked on every
  single transition (a requeue undone by a dequeue within the same event is still seen). Step 8's set:
  no duplicate in any sequence, zombies included (nothing is requeued after an intent); no lost job;
  terminal states final and `queued ⇒ attempt < max`; no requeue after an intent; the oracle passes
  exactly when there is no duplicate and the job is terminal; R2a at most one worker holds a valid
  lease, and it is the latest dequeuer; R2b the token never decreases. Plus deterministic zombie
  scenarios. Event arrays are generated at `size: "max"`: fast-check's default small size left 60% of
  runs without a single dequeue.
- **Model vs real** (`modelVsReal.db.test.ts`, R1): fast-check commands (dequeue, heartbeat, intent,
  complete to each target, recover, tick) run against the model and the real SQL on a test schema;
  after every command each job's state, token, owner, attempt, outcome and lease (within 1 s) must
  match, and so must each command's own answer; R2a/R2b are checked on the database too. 200 seeded
  sequences of up to 25 commands (about 3 s). **Time is simulated by shifting every stored lease back
  by dt**, exactly equivalent to the database clock moving forward because every rule compares
  `lease_expires_at` with `now()`; the clock itself is never faked. Commands whose answer depends on a
  lease within 1 s of expiry are not generated, so the milliseconds of real time a sequence takes cannot
  flip a comparison.

**Mutation-checked** (each reverted after): `recoveryAction` requeueing an expired `committing` job fails
properties 1, 5 and 6 (shrunk to `dequeue, intent, click, crash`); T2 without `lease_expires_at > now()`
fails model-vs-real (shrunk to `dequeue(wB), tick(31), heartbeat(wB)`); T6 without the token bump fails
it (`dequeue(wA), tick(45), recover(wA)`). An earlier version of the properties missed the first mutant
(per-event checks and short arrays); that is why the checks are per transition and the arrays full-size.

**Alternatives considered.** Properties on the model only (the model could drift from the SQL unseen,
which is what R1 exists to catch); faking the database clock (a test-only `now()` would mean test-only
SQL); a TLA+ spec (a second language for one state machine, and nothing would tie it to the code).

**Why.** The safety argument of Day 2 is a set of invariants over interleavings no example test
enumerates; the model makes them checkable at thousands of sequences a second, and the model-vs-real
test is what lets the properties speak about the SQL the workers actually run.

**Date.** 2026-11-11

## D40: The crash matrix judges every point against its expected Day-2 outcome, at a 5 s lease and a 2 s heartbeat

(Step 8, plan section 9; reviewer decision 6.)

**Decision.** `scripts/crash-matrix.ts` gains `--heartbeat-seconds` and `--expect <phase>`; a point
passes only if the fault fired there, the oracle passes, **and** the final job matches
`src/chaos/crashExpected.ts` (state, outcome, attempt, ledger rows): "oracle ok" alone would pass a
`needs_human` with 0 rows, which is the wrong answer once verify exists. Step 8's expectations: every
point before the intent (`after-dequeue` … `after-step-10`) → requeued (T6.1), attempt 2 `succeeded`,
1 row; `before-submit` → `needs_human` / `commit_uncertain`, 0 rows; `after-submit`, `after-step-12`,
`before-complete` → `needs_human` / `commit_uncertain`, 1 row; `after-complete` → `succeeded`, 1 row;
never 2 rows. The matrix runs at `--lease-seconds 5 --heartbeat-seconds 2` (locally and in the
report-only CI job) so a point costs seconds, not a 30 s wait; Compose keeps 30/10, which chaos
exercises. **Step 10 adds one matrix run at the production 30/10**, saved as evidence (reviewer
decision 6).

**Alternatives considered.** Run the matrix at 30/10 always (16 points × at least 30 s of waiting per
run, for the same transitions); judge by the oracle alone (see above).

**Why.** The matrix is the brief's per-step-boundary exactly-once check; it has to say what the right
answer is at each boundary, not merely that nothing was duplicated or lost.

**Date.** 2026-11-11

**Amendment (Step 9, 2026-11-14).** `--expect step-09` (now the default) judges the after-intent points
as **verified**: `before-submit` → T6.4 verify `[0, 0]` → resubmitted → attempt 2, 1 row;
`after-submit` / `after-step-12` / `before-complete` → T6.4 verify `[1]` → `succeeded` / `already_done`,
attempt 1, 1 row. The matrix also runs **scenarios**, not just points. A two-fault scenario `X>Y` runs
three workers in turn: one that dies at X; one that recovers the job and dies at the recovery-internal
point Y (inside T6, or in the verify phase); and a clean one. It passes only if both faults fired.
There are seven, from step-08 section 9's second table: `src/chaos/crashExpected.ts`
`RECOVERY_SCENARIOS`. The CI job moved to `--expect step-09` with a 60 s drain cap. Evidence:
`evidence/crash-matrix/step-09/`, 23/23.

## D41: A completion the state guard forbids is `illegal_transition`, not `lease_lost`

(Step 9, reviewer decision A1.)

**Decision.** When a fenced write (T4; and in Step 9 also T5, T7, T8) matches 0 rows, the same
transaction re-reads the job's `fencing_token` (`readFence` in `src/worker/complete.ts`). Then:
- **The token moved:** someone else holds the job, so the result is `lease_lost`, as before.
- **The token is unchanged:** this worker still holds the job, and the guard (`completionAllowed`, or the
  write's own state guard) refused the transition it asked for. That is a **bug** in the caller. The
  attempt row (or verify phase row) records `illegal_transition`, the worker logs it at error level, and
  the counter `illegal_transitions_total` goes up (`src/worker/metrics.ts`, in process; Day 3 exports it).

In both cases the job is left as it is: its lease expires and recovery takes it. The model
(`src/fleet/model.ts`) makes the same distinction, so the model-vs-real test checks it.

**Alternatives considered.** Keep one `lease_lost` answer for every 0-row write: a bug that tries to
requeue a job past its intent would look exactly like a routine lost lease, and nobody would see it.
Throw and crash the worker: recovery would handle the job the same way, but every bug would also cost a
browser, a process restart and the worker's other work.

**Why.** "Someone else owns this job" is normal in a fleet; "this worker asked for a transition the state
machine forbids" never is. They need different alarms.

**Date.** 2026-11-13

## D42: `transfer-history-lookup` 1.2.0 reads the first match's Reference and knows the bank's 503 page; the mock bank can lag its history

(Step 9; step-08 reviewer decision 5, step-09 reviewer decisions 4 and 5.)

**Decision.** Lookup 1.2.0 makes three changes:
- After reading the count, its step-10 reads the first body row's **Reference** on the history grid
  (output `firstMatchRef`), on all three tenants. A job that verify finds already done therefore keeps
  `confirmationRef` = the bank's row id, and the oracle's MISMATCH check stays uniform (D32).
- The bank's 503 "System unavailable" page is a **known outcome**, `BANK_UNAVAILABLE`. Verify can then
  tell "the bank is down" from "a page it cannot understand" (D44).
- The mock bank shows an empty filtered history as one "No matching transfers." row, so the grid's first
  body row always exists.

The mock bank also gains `/control/history-lag/:ms`. A ledger row stays hidden from the history pages, the
count included, until it is that old. The rule is applied at read time, and `/control/ledger` (the oracle)
sees every row at once.

The new version was approved with `catalog approve` (version, digest, and the tenant-a/b/c override digests,
D30). The basis is `evidence/transfer-history-lookup-1.2.0/` (26 script checks against the ledger), and
`committedApprovals.test.ts` asserts the version and all three digests.

**Alternatives considered.** Have the oracle accept `already_done` without a reference (weaker: a wrong row
would pass). Read the reference only in verify, through a second capability (two artifacts to approve and
keep in step for one page).

**Why.** The history page is the only place verify can learn anything. The lookup has to return
everything a decision needs, and say plainly when the bank itself is the problem.

**Date.** 2026-11-13

## D43: The verify phase: a run that may have committed goes straight into its owner's verify (T5); two lookups with a settle period between them decide; T7 writes the decision

(Step 9; docs/plans/step-08.md section 5, step-09 reviewer decisions 1 and 4.)

**Decision.**
- **Who verifies.** Usually the worker whose own run may have committed. That covers a `commitUncertain`
  result, and a throw or abort after a T3 that was not a `FencingError` (D37). `jobOutcomeFor` sends
  such runs to **T5**, which moves the job from `running`/`committing` to `verifying`. In one fenced
  transaction T5 bumps the token, grants a fresh lease, closes the attempt row, and opens a
  `job_verifications` phase whose `prior_status` is the run's `ReplayResult` status. The worker then
  verifies at once, under a heartbeat on the new token. Otherwise the verifier is a worker that claimed
  the job in recovery (D45). T4 refuses a `verifying` target, in SQL and in `completeJob`.
- **The procedure** (`src/worker/verify.ts`):
  1. Lookup #1: lookup 1.2.0 for (memberId, memo_key), read-only, no `approveRisky`. A transient result
     (session timeout, interstitials exhausted, a network-level throw) gets one retry.
  2. If it counted 0, wait the **settle period** (`ROTE_VERIFY_SETTLE_MS`, default 5 s; the heartbeat can
     abort the wait) and run lookup #2 the same way.
  3. Decide with the pure `verifyDecision` (`src/fleet/stateMachine.ts`), one row per line of step-08
     section 5's table:
     - `[1]` or `[0, 1]` → `succeeded` / `already_done`, `confirmationRef` = `firstMatchRef`.
     - `[0, 0]` with attempts left → `queued` (`commit_intent_at` cleared). This is **the only retry after
       an intent**.
     - `[0, 0]` with no attempts left → `failed` / `not_committed_attempts_exhausted`.
     - `[0, 0]` after a refusal shown after Submit (`prior_status` = `business_outcome`) →
       `business_outcome`; the refusal stands and the job is never retried.
     - `[2+]` or `[0, 2+]` → `needs_human` / `ambiguous`.
     - A page that loads but cannot be read → `needs_human` / `unreadable`.
     - The bank unavailable → deferred (D44).
  4. **T7** writes the decision, fenced on the verify token, and ends the phase row with its lookups and
     decision. A non-success result keeps the original result and adds `result.verify` (lookups, evidence
     references). A lost lease writes nothing to `jobs`; the phase row records `lease_lost`.

**Alternatives considered.**
- For T5, keep Step 8's interim and park every lost Submit response as `needs_human`: one human page per
  lost response, for questions the bank's history answers in seconds.
- Let recovery verify after the lease expires: a full lease of latency, for no safety gain.
- A single lookup with no settle period: a history that lags the ledger reads 0, and that 0 resubmits a
  transfer that happened (D47).
- No retry at all (the brief's strict reading): approved as one retry (step-08 reviewer decision 4).
- A dedicated verifier pool: more processes, for work every worker can already do.

**Why.** After an intent, the job must not be retried blindly. The bank's own history, searched by the
memo key the job wrote, is the only witness. Two looks with a pause between them, and a decision
function with one row per case, make each outcome traceable to what the bank showed.

**Date.** 2026-11-13

## D44: A bank that is unavailable is not ambiguous: the verify defers (T8) within a budget, outside the crash cap

(Step 9, step-09 reviewer decision 5.)

**Decision.** `classifyLookup` tells four answers apart:
- **unavailable**: the lookup's `BANK_UNAVAILABLE` outcome (the 503 page, D42), or a transient that is
  still there after the one retry;
- **transient**: session timeout, interstitials exhausted, or a network-level throw;
- **unreadable**: anything else that is not a count (another business outcome, an unexpected page, a
  count that is not a number);
- **count**: the history was read, with n matches.

Unreadable and 2+ matches go to `needs_human` at once. Unavailable **defers** the verify with T8, one
fenced transaction:

```sql
UPDATE jobs
SET fencing_token = fencing_token + 1, lease_expires_at = now() + make_interval(secs => $backoff),
    error = $why, updated_at = now()
WHERE id = $1 AND fencing_token = $2 AND lease_owner = $3 AND state = 'verifying'
RETURNING fencing_token;
-- + the phase row: ended_at = now(), decision = 'deferred', lookups
```

- The job **stays `verifying`**. `lease_owner` stays the deferring worker, because
  `jobs_active_has_owner` requires an owner on every active row. The **token is bumped**, so that worker
  holds nothing any more: its heartbeat or a later write would match 0 rows.
- The lease is set to `now() + backoff` on the database clock: 5 s, doubling each time, capped at 60 s
  (`ROTE_VERIFY_DEFER_BACKOFF_SECONDS`). When it expires, any worker's recovery resumes the verify
  (T6.7, D45) as a new phase with a fresh lease.
- Deferral has its own **budget**: 600 s from the end of the cycle's first deferral
  (`ROTE_VERIFY_DEFER_BUDGET_SECONDS`, measured with the database clock). After that, `verifyDecision`
  escalates to `needs_human` / `verify_unavailable`.
- Deferred phases **never count toward the 3-phase crash cap** (T6.6), and a deferred job keeps its tenant
  slot (`verifying` is an active state).

`job_verifications` gains the decision `deferred` and the reason `resumed`, and a phase row is decided
exactly when it is ended (migration `0003_verify.sql`).

**Alternatives considered.**
- A new `deferred` state with no owner: a new state for every CHECK, for `ACTIVE_STATES` and for the
  tenant cap, when the lease columns already express "nobody holds it until time T".
- Set `lease_owner` to NULL: forbidden by `jobs_active_has_owner`, and relaxing that CHECK would weaken
  every other active state.
- Keep the verifier holding the job with its heartbeat while it sleeps: one worker and one browser tied
  up per job for up to 10 minutes; in a fleet-wide outage every worker would be parked.
- `needs_human` at once (the brief's strict rule): a 30 s outage would page a human for every in-flight
  job.

**Why.** For a legacy back office, an outage is the expected failure, not the exceptional one. A
deferral costs nothing in safety: no decision is made without a readable history, and the job stays
fenced. Saved evidence: `evidence/verify-bank-outage-30s/` (D47 has the history-lag counterpart).

**Date.** 2026-11-13

## D45: Recovery claims expired commits and verifies them itself (T6.4–T6.7); a verify cycle escalates after 3 dead phases

(Step 9; docs/plans/step-08.md section 4, step-09 reviewer decision 2.)

**Decision.** `recoveryAction` gains three ways to claim a job for the recovering worker (`state =
'verifying'`, token + 1, `lease_owner` = the recoverer, its own lease, a new phase row):
- **T6.4** an expired `committing` job (replaces Step 8's T6.3, which parked it);
- **T6.5** an expired `verifying` job whose phase died (still open, closed `crashed` by this recovery,
  `lease_lost`, or `illegal_transition`), while the cycle has had **fewer than 3 dead phases**;
- **T6.7** a `verifying` job whose newest phase was `deferred` (D44) or `handed_off` (D46).

**T6.6** escalates the third dead phase of a cycle to `needs_human` / `verify_exhausted`. A *cycle* is the
run of phases since the newest one that started one (reason `commit_uncertain` or
`lease_expired_in_committing`). `VERIFY_CYCLE_SQL` derives it from `job_verifications`, and the model
derives it the same way. A claim is one statement (`CLAIM_TO_VERIFY_SQL`). The dead holder's open attempt
or phase row is closed `crashed` in the same transaction. The sweep **stops at a claim**: that job becomes
this loop iteration's work, so the worker verifies it at once. A kill inside T6 rolls back and releases the
row lock, and the next recoverer takes the job (crash point `recover-in-transaction`).

**Alternatives considered.**
- Count every phase toward the cap: a long outage would exhaust jobs that never crashed (reviewer
  decision 5).
- Have recovery only release the job, for any worker to dequeue: a second state for "waiting to be
  verified", and a gap in which nobody owns a possibly committed transfer.
- Record verify phases as attempts: `attempt` counts Submit clicks (D21's `queued ⇒ attempt <
  max_attempts`), and a verify never clicks.

**Why.** A job that may have committed should be in someone's hands at every moment, under a lease. Only
a verifier that keeps dying is a reason to stop; a slow bank is not.

**Date.** 2026-11-13

**Amended by D58** (2026-11-18): the separate cap of 3 dead verify phases is gone. T6.6 escalates at the job's one crash budget (`max_crashes`, every worker death counted) as `needs_human` / `crash_limit`; `verify_exhausted` is no longer produced.

## D46: `rote jobs reverify <id>` hands one parked job to recovery, by id only, fenced on its state

(Step 9; step-09 plan item 7, reviewer decision 3.)

**Decision.** `rote jobs reverify <id> [--tenant] [--by] [--database-url]` (`npm run jobs`) moves **one**
`needs_human` job to `verifying`. It accepts only the "could not tell" outcomes: `commit_uncertain`
(including Step 6–8's parked jobs), `unreadable`, `verify_unavailable` and `verify_exhausted`. It never
accepts `ambiguous`, which means two rows may exist and needs a person. One fenced transaction does the
hand-off:
- the job gets token + 1, `lease_owner` = `--by`, and a lease **already expired**;
- a phase row is inserted already ended, with decision `handed_off` and the job's prior status.

The next worker's recovery resumes the job (T6.7) and verifies it. Refusals exit 1 (no such job, wrong
tenant, not reverifiable); bad arguments exit 2.

**Alternatives considered.**
- Move parked jobs automatically after Step 9 shipped: a person may already be working on one.
- `--all-commit-uncertain`: rejected by the reviewer (one at a time, by id).
- Have the CLI run the lookup itself: a second verify path to keep in step with the first.

**Why.** Humans decide which parked jobs to hand back. The machinery that decides them stays the one
recovery path (T6.7, then the verify phase), so a hand-off is verified exactly like a crash.

**Date.** 2026-11-13

## D47: The verify settle period must exceed the bank's history visibility delay (a deployment requirement); the reconcile pass is the backstop

(Step 9, step-09 reviewer decisions 1 and 4.)

**Decision.** `ROTE_VERIFY_SETTLE_MS` (default 5000) is documented, in `src/worker/main.ts`,
`src/worker/verify.ts` and the README, as a **deployment requirement**: it must exceed the longest delay
between the bank committing a transfer and the transfer appearing in its history search. Settle ≥ lag is
**sufficient on every path**. Lookup #2 renders at least `settle` after lookup #1 began, and lookup #1
begins after the write. A worker crash only adds margin: its job is verified once the lease expires
(about 30 s in production). That margin cannot be counted on, because the T5 path verifies about 1 s
after the write. A history slower than that has to be met by raising the setting, never by trusting the
lease. The reconcile pass (Step 10) is the backstop that makes a duplicate from a misconfigured settle
period loud.

**Evidence** (`evidence/settle-vs-history-lag/`, `npm run verify-scenarios -- --family lag`). Six runs,
each judged by a script against its own measured timing (render window per lookup, from the lookup's
`run.jsonl`):
- Immediate verify (T5): lag 3 s → `[0, 1]`, 1 row; lag 8 s → `[0, 0]` → resubmitted → 2 rows,
  DUPLICATE. These are exactly the reviewer's predictions.
- A crash after Submit at the matrix's 5 s lease: the same lags give `[1]` and `[0, 1]`, one row each; lag
  30 s → DUPLICATE.

The reviewer predicted `[0, 1]` and DUPLICATE for the crash path too. That prediction assumed the verify
starts at the crash, and the README explains the difference.

**Alternatives considered.**
- Derive the settle period from the lease ("a crash always waits a lease anyway"): wrong for T5.
- Keep looking until a timeout instead of exactly twice: it still needs a bound, which is the same setting
  under another name, and every `[0, 0]` resubmit gets slower.
- Have the mock bank never lag: the `[0, 1]` path would stay untested (the reviewer's reason for adding
  `/control/history-lag`).

**Why.** Verify can only be as good as the history it reads. Whether a history lags, and by how much, is
a property of each deployment's bank, so it has to be configured and stated, not assumed.

**Date.** 2026-11-14

## D48: A `slow` vitest project for the integration files that wait, in the browser files' pool with one longest-first queue; overlapping them with the unit/DB files was measured and rejected

(Step 10, plan section 6; reviewer decision 6: the first code commit of Step 10.)

**Decision.** `vitest.config.ts` has three projects. `unit-db` is unchanged (group 0, full parallelism).
`browser` and the new **`slow`** share group 1 and one pool of at most `BROWSER_TEST_WORKERS` (3) files, so
D31's browser cap covers both. `slow` holds the integration files that mostly wait on leases, a deliberately
slow bank, an outage or worker child processes: `faults`, `lease` and `verify` (moved out of `browser`), and
from Step 10's later commits `crashSubmit`. All three projects run in `npm test` and in CI; nothing is
skipped. `npm run test:fast` (`--project unit-db --project browser`) leaves the slow files out for a quick
local loop, never as a commit gate.

vitest's own sequencer orders a group's files by **project name** before duration ("projects run
sequential"), which queued every slow file behind every browser file. **`vitest.sequencer.ts`** is vitest's
comparator without that step, so group 1 is one longest-first queue across both projects, as it was when the
slow files were browser files; with no recorded durations (a fresh CI checkout) the slow files go first.

The guard test (`browserProject.test.ts`) requires every Chromium-launching file, worker child processes
included, to be in exactly one of the two lists, and every slow file to be a `*.db.test.ts`; `npm run
test:unit` leaves the slow project empty (`passWithNoTests`).

**Measurement** (`evidence/step-10/slow-project/README.md`: every run's full log and JSON per-file timeline;
`scripts/test-timeline.ts` prints them). An interleaved A/B, 3 rounds, nothing else running. "Before" is the
pre-D48 arrangement; the first "after" ran the slow project in group 0, beside `unit-db`, to overlap its
waiting with the unit/DB CPU work:

| Round | Before (s) | Slow in group 0 (s) |
| --- | --- | --- |
| 1 | 168.5 | 160.3 |
| 2 | 171.6 | 180.0 |
| 3 | 215.4 | 215.3, **6 tests failed** |
| mean | 185.2 | 185.2 |

No gain: overlapping made both sides slower (`modelVsReal.db.test.ts` about 40 → 75 s, `verify` 59 → 75 s),
and in round 3, with the machine loaded, it failed six tests (model vs real past its slack, two recovery
tests' 5 s timeouts, `faults`' setup hook). Then the slow project in group 1 WITHOUT the sequencer: the
slow files ran after the browser files (group 1: browser 45–160 s, slow 159–213 s), slower by design. With
the sequencer: it packs group 1 as tightly as the "before" runs did (span / summed file time 0.36 against 0.355-0.36),
so the scheduling is the one the suite had before the slow project existed. The committed run passed
572/572 in 203.4 s on a machine loaded enough that every file ran slower than in the A/B's first rounds
(`final-4`). The runs on the way there are in the README, including one red gate run whose failure was
the model-vs-real load flake in unit-db, not the slow project (`evidence/step-10/flakes.md` 1).

**Alternatives considered.**
- *The slow project in group 0* (measured above): no gain, and flaky under load.
- *Group 1 with vitest's default order* (measured above): the slow files run last.
- *Name the projects so "slow" sorts first:* it works by accident of spelling, and it is slow-first, not
  longest-first.
- *Its own group after `browser`:* the groups run one after the other, adding the slow files' longest one
  to the wall time.
- *Raise group 1's cap to 4:* D31 measured cap 4 as faster (102.3 s vs 108.8 s; 19 vs 15 peak Chromium
  processes) but chose 3 to halve peak memory on the 8 GB laptop. Changing it is D31's decision; noted for
  the reviewer.
- *Skip the slow files locally:* never; they run in every `npm test` and every CI run.

**Why.** The project boundary is what the reviewer asked for: the waiting integration files are named,
guarded, and can be left out of a quick loop, while the gate still runs everything. The measurements say
where they can run without making the suite slower or flakier: in the pool they were already in, in the
same order.

**Date.** 2026-11-14

## D49: A requeue after a failure backs off: `not_before`, 10 s × 3^(attempt−1), jittered, capped at 120 s

(Step 10, plan section 1; reviewer decision 2: option B.)

**Decision.** Migration **`0004_day2_exit.sql`** (all of Step 10's schema) adds `jobs.not_before`, with the
CHECK `jobs_not_before_only_queued` (`state = 'queued' OR not_before IS NULL`).
- **T4's requeue** (`COMPLETE_JOB_SQL`) sets `not_before = now() + make_interval(secs => $8)` (database
  clock, D22). The worker computes `$8` with the pure `requeueBackoffSeconds(attempt, random)`:
  `min(120, 10 · 3^(attempt−1))` × a jitter in [0.8, 1.2), so 10 s, 30 s, 90 s, then 120 s. Any other T4
  target leaves it NULL. Each retry still consumes an attempt (D21 unchanged).
- **The dequeue** skips a job until its backoff has passed. `CLAIM_TENANT_SQL`'s `EXISTS` and its `ORDER BY`
  subquery, and `PICK_JOB_SQL`, each test `(not_before IS NULL OR not_before <= now())`. Otherwise a tenant
  whose only queued jobs are not yet due would be claimed, yield nothing and be excluded on every dequeue,
  and fairness would rank a tenant by work it may not run yet. `LEASE_SQL` clears `not_before`.
- **No backoff** for a crash requeue (T6.1, `RECOVER_JOB_SQL`) or a verified resubmit (T7,
  `VERIFY_RESULT_SQL`): neither failure was the bank's, and T6.1 already waited out a lease.
- The worker logs `retryInSeconds` on a requeue; `GET /jobs/:id` shows `notBefore`.

With 3 attempts, the earliest the third attempt can run is 0.8 × (10 + 30) = **32 s** after the first
failure (`minRequeueScheduleSeconds`), so the brief's 30 s bank outage fails no job. Longer outages are Day
4's circuit breaker (reviewer decision 2).

**Tests.** Unit: the schedule, the jitter bounds, the refusals, the 32 s bound. **Property 7** (a new,
smaller simulation: one job, 1–3 workers polling as eagerly as possible, one outage, every transition
through the model and the real `jobOutcomeFor`): an outage shorter than 32 s never fails the job (10 000
runs), and the bound is tight: fast-check finds a failed job with a longer outage, and with a 30 s outage
and no backoff (the "T4 requeue without `not_before`" mutant, in the model). The main simulation's T4
requeue backs off too. Model vs real: `not_before` is compared after every command (within 1 s), T4
requeues are generated with backoffs, the tick shifts `not_before` with the leases, and the test requires
that a dequeue was held back by a backoff at least once. DB: the dequeue respects `not_before`; the oldest
DUE job is picked; the tenant claim skips a tenant with no due work; fairness ranks by due work only (a
test that fails if the held-back job were counted); T4 sets it by the database clock and only for a
requeue; T6.1 and T7 leave it NULL; the 0004 CHECK. Integration (`faults.db.test.ts`, slow project): the
brief's 30 s `errors/on` from the first attempt: the attempts back off (each ≥ 8 s apart), the attempt
after the outage succeeds, 1 ledger row.

**Alternatives considered.**
- **A.** A bank-unavailable failure before Submit costs no attempt: transfer 1.2.0 to recognize the 503
  page, re-approval with override digests, and a free-attempt count in D21's CHECK. It survives outages of
  any length, but it is a capability change and a CHECK change for a case Day 4's breaker owns.
- **C.** Bring Day 4's circuit breaker forward (the `breakers` table exists): Day 4 work either way.
- Back off in the worker (sleep before releasing the job): holds a worker, a browser and a tenant slot
  while waiting, and uses the worker's clock.
- Back off T6.1 too: a crash is not the bank's fault, and the lease expiry already cost 30 s.

**Why.** "Retries back off" is the brief's bank-slow/down row. A database-clock `not_before` is the
smallest change that meets it: one column, one CHECK, one clause in each dequeue query, and nothing held
while a job waits.

**Date.** 2026-11-14

## D50: The reconcile pass: a job that succeeded after a resubmit is re-read once, after lease + settle + margin; 2+ matches move it to `needs_human` / `duplicate_suspected`; `GET /jobs/:id` says when a job is `settled`

(Step 10, plan section 2 (step-08 section 9a, R3); reviewer decision 3 and its addition.)

**Decision.** Verify + resubmit reopens the zombie window (step-08 section 6): a worker frozen after its
intent can click after another worker verified `[0, 0]` and resubmitted, and the bank has no lease to
check. The window is not closed; it is made **loud**. Only a job that **succeeded after a resubmit** can
carry such a late second transfer, so only those are reconciled.
- **Marking.** T4 (to `succeeded`) and T7 (`already_done`) set `reconcile_after = now() + $due` when the job
  has a `resubmitted` verify phase (an `EXISTS` on `job_verifications`). `$due` = lease + settle + margin
  (`reconcileDueSeconds`; `ROTE_RECONCILE_MARGIN_SECONDS`, default 25, so 30 + 5 + 25 = 60 s in production):
  by then a zombie frozen across its lease has had a full settle period and the margin to click.
- **R1, the claim** (`RECONCILE_CLAIM_SQL`, in `beforeDequeue` after the recovery sweep, at most one per
  loop iteration, and only when the sweep claimed nothing to verify). The job **stays `succeeded`**; the
  reconcile lease is `lease_owner` / `lease_expires_at` on the succeeded row (`jobs_lease_pair` holds;
  `jobs_active_has_owner` does not apply); token + 1; a `job_verifications` row with reason `reconcile`. A
  dead reconciler's open row is closed `crashed` and its expired lease is claimable again (T6 only looks at
  active states). No heartbeat: one lookup takes about a second against the lease, and a reconciler whose
  lease expired is fenced by the next claim's token bump (it is read-only).
- **One lookup** (the verify lookup, 1.2.0, one retry if transient), then the pure `reconcileDecision`:
  1 match → `reconciled` (stays succeeded); 2+ → `duplicate_suspected` (`needs_human`,
  `duplicates_detected_total` + 1, one error-level log line); 0 or unreadable → `reconcile_unreadable`
  (`needs_human`: a succeeded job whose transfer the history cannot show is itself an alarm); unavailable →
  `reconcile_deferred` (`reconcile_after` moves by D44's backoff; past D44's budget → `reconcile_unreadable`).
- **R2, the result** (`RECONCILE_RESULT_SQL`), fenced on (id, token, owner, state `succeeded`); 0 rows →
  `readFence` (D41). A `needs_human` decision keeps the job's result and adds `result.reconcile`
  (`decision`, `matches`, `firstMatchRef`, `jobConfirmationRef`, `lookups`, `evidenceRefs`).
  **`reconciled_at` is set by every decision except a deferral** (the plan set it only for `reconciled`),
  so "the pass decided" is one column.
- **`settled`** (reviewer decision 3's addition). `GET /jobs/:id` returns `settled: true` when the job is
  terminal and no reconcile is due: `reconcile_after IS NULL OR reconciled_at IS NOT NULL` (`jobSettled`).
  Until then a succeeded job can still change to `needs_human`; the README says so.
- **The one exception to terminal finality**: `succeeded` → `needs_human` (`duplicate_suspected` /
  `reconcile_unreadable`), approved by the reviewer. `rote jobs reverify` never accepts either outcome.
- `job_verifications` gains reason `reconcile` and four decisions, with a CHECK that ties them to that
  reason; `VERIFY_CYCLE_SQL` (and the model) ignore reconcile rows, so a verify cycle is only verify phases.
- Counters `duplicates_detected_total` and `reconcile_decisions_total{decision}` (in process until Day 3).

**The honest limits.**
- A zombie frozen longer than the delay that also beats its overdue heartbeat on waking clicks **after**
  the reconcile read, and that duplicate is silent again (reviewer decision 5). The end-of-day batch
  (D51) re-reads every such job in a window, regardless of `reconciled_at`.
- Lookup 1.2.0 reads only the FIRST match's Reference. With 2 matches the reconcile records the count, the
  first match's reference and the job's own `confirmationRef`; when the history lists the job's own row
  first (the mock bank lists oldest first), the second row's reference is in the evidence screenshot, not
  in a field. Reading every match is a lookup 1.3.0 (re-approval), not done here.
- Only `succeeded` jobs are reconciled. A job that ends `failed` or `business_outcome` after a resubmit can
  also meet a zombie's late click (1 row against a job that says it did not move money; the oracle's
  UNRECORDED_COMMIT). Not covered; an open question for the reviewer. **Closed by D55** (the reviewer decisions
  on 10a, decision 2): every terminal job a verify read `[0, 0]` on is reconciled, expecting 1 row for
  succeeded and 0 for failed / business_outcome.

**Tests.** Unit: every row of `reconcileDecision`, `reconcileDueSeconds`, `jobSettled`. Property: terminal
finality with the one exception; **property 8**: after a drain past the reconcile delay, a job never stays
`succeeded` with 2+ rows unless a row became visible only after the reconcile's read (the zombie after the
pass); **property 9**: with the end-of-day batch after the drain, never at all. Model vs real: R1, the batch
claim and R2 per decision, `reconcile_after` / `reconciled_at` after every command, a sequence family that
starts from a job that succeeded after a resubmit. DB: T4/T7 marking (and not without a resubmit); R1's due
selection, `SKIP LOCKED`, a re-claim after an expired reconcile lease (the dead row closed `crashed`); R2 per
decision; a stale R2 writes nothing; the 0004 CHECKs. Integration (real lookup, real bank): two ledger rows
for one memo → `duplicate_suspected` with the count and both refs on the job; 1 row → `reconciled`.

**Alternatives considered.**
- Keep `succeeded` with outcome `duplicate_suspected` plus the alert (gentler for API clients, but the
  brief's `needs_human` list would not show it): the reviewer chose `needs_human`.
- Reconcile every succeeded job: a history read per job for a window only resubmitted jobs have.
- A second, later reconcile (e.g. +15 min): the reviewer chose the batch command instead (D51).
- A heartbeat during the reconcile: a lookup is a second against a 30 s lease, and a re-run is harmless.

**Why.** The window cannot be closed from outside the bank (it has no lease to check), so the system must
look again after the window and say so loudly. Limiting the look to resubmitted jobs keeps the cost at one
read per job that could possibly be affected.

**Date.** 2026-11-14

**Amended by D59** (2026-11-18): a reconciler's deaths are counted on the job (`reconcile_crashes`), apart from its crash budget. At `max_crashes` of them the workers' pass abandons the job's reconcile (R3): the job keeps its state and is settled, but with `reconcile: "abandoned"` on `GET /jobs/:id` (none / pending / reconciled / flagged / abandoned).

## D51: `rote reconcile --since <duration>`: end-of-day reconciliation re-reads every job that succeeded after a resubmit, regardless of `reconciled_at`

(Step 10, reviewer decision 5.)

**Decision.** The reconcile pass (D50) looks once, at lease + settle + margin. A zombie frozen longer than
that, which also beats its own overdue heartbeat on waking, clicks after the look, and its duplicate is
silent again: that is stated as the pass's honest limit. Banks close the gap the way they always have, with
an end-of-day reconciliation, so the reviewer asked for one:

```
npm run reconcile -- --since 24h [--tenant tenant-a] [--by <name>] [--database-url <url>] [--evidence-dir <dir>]
```

- **The window** (`RECONCILE_WINDOW_SQL`): every job still `succeeded` with `reconcile_after` set (it
  succeeded after a resubmit) whose `reconcile_after` is inside `--since`. (**D55** widens it to `failed` and
  `business_outcome` jobs marked after a `[0, 0]` verify, flagged `unrecorded_commit_suspected` on 1+ rows.) `reconcile_after` is the success
  moment plus the reconcile delay (moved later by a deferral), so the window reaches back `since` plus one
  delay: a few more jobs than strictly "succeeded in the window", never fewer, and it is read-only.
- **Each job, one at a time**: the batch's claim (`RECONCILE_CLAIM_JOB_SQL`: by id, `succeeded`, reconcile
  lease free, **regardless of `reconciled_at`**), then exactly the workers' reconcile phase: one lookup, the
  pure `reconcileDecision`, R2. So 2+ matches are flagged exactly like R2 (`needs_human` /
  `duplicate_suspected`, `duplicates_detected_total`, the error log line), and the run's rows carry the
  batch's `--by` name.
- A job whose workers' pass is **not due yet** is left to it (reported `not_due`): reconciling it early
  would set `reconciled_at` before the window the workers' pass exists for. A job another reconciler holds
  is reported `busy`.
- **Read-only toward the bank**: only the history lookup runs, never `approveRisky`; the integration test
  checks the ledger is unchanged.
- **Exit code**: 0 when every job in the window reconciled (or was not due); 1 when it flagged a job or
  left one undecided (deferred, busy, fenced out): a human reads the summary; 2 when it could not run (bad
  arguments, no database, a missing credential). Credentials come from the same `ROTE_CRED_*` variables as a
  worker's.

**Tests.** DB (scripted lookups, `reconcile.db.test.ts`): a job the workers' pass reconciled with 1 match
is re-read and flagged when the history now shows 2; a not-yet-due job is left alone; a job never
resubmitted is never read; the window excludes older jobs; a held job is `busy`; the duration parser.
Integration (real lookup, real bank): a succeeded-after-resubmit job, a second ledger row with its memo
added after the workers' pass reconciled it, the batch flags it and the ledger is unchanged. The property
test models the batch after the drain (property 9: then no job stays `succeeded` with 2+ rows).

**Alternatives considered.**
- A second, late reconcile in the workers (e.g. +15 min): another timer per job, still a fixed window; the
  reviewer chose the batch.
- Reconcile not-yet-due jobs too: steals the workers' pass's window (see above).
- Reconcile every succeeded job in the window: a history read per job for a hazard only resubmitted jobs
  carry.

**Why.** A fixed-delay check always leaves a later window; a periodic sweep over a window, run by an
operator, closes it the way back offices already do, with the same decision table, so a flag means the same
thing whoever raised it.

**Date.** 2026-11-14

**Amended by D59** (2026-11-18): the batch also re-reads a job whose reconcile the workers' pass abandoned (`reconcile_abandoned_at`; its log line shows `wasAbandonedAt`). It counts a dead reconciler it finds and never abandons.

## D52: The zombie window, measured and made loud: the `stall-after-intent` fault (heartbeat suspended) and `evidence/zombie-window-limit/`

(Step 10, plan section 3; reviewer decisions 4 and 5; step-08 section 6.)

**Decision.**
- **A stall fault point**, `stall-after-intent`, doubly gated like every fault (`ROTE_FAULT` +
  `ROTE_FAULT_ENABLE=1`) and needing `ROTE_FAULT_STALL_MS` (1..600 000; refused with any other point, and
  this point is refused without it). Right after T3 commits, the worker **stops its heartbeat** (a frozen
  process runs no timers), writes `ROTE_FAULT stalling at stall-after-intent for <ms> ms` to stderr, sleeps
  the stall without any abort signal, writes `ROTE_FAULT stall over: clicking Submit now`, and returns, so
  the click goes out the moment it "wakes". That is the window's worst case by construction (the zombie acts
  before its heartbeat could notice the lost lease), and the reviewer approved it as the evidence; no
  `SIGSTOP` variant (its timing between T3 and the click cannot be aimed from outside).
- **`npm run verify-scenarios -- --family zombie`** → `evidence/zombie-window-limit/`. One job; lease 5 s /
  heartbeat 2 s; settle 5 s; a 30 s stall; the reconcile margin 10 s (delay 5 + 5 + 10 = 20 s). The zombie
  starts first; the clean worker starts once the job is `committing`. The judge checks, from the database,
  the ledger and the workers' logs:
  1. T6.4 by the clean worker → verify `[0, 0]` → resubmitted;
  2. attempt 2 (clean) succeeded, and the job's `confirmationRef` is the first ledger row;
  3. the zombie woke and clicked: **2 ledger rows, oracle DUPLICATE** (the honest limit), and its late
     result was fenced (`lease lost; outcome NOT recorded`);
  4. the reconcile read 2 matches: `needs_human` / `duplicate_suspected`, `result.reconcile.matches = 2`,
     and `duplicates_detected_total = 1` over the workers' error lines;
  5. the order of events, from the timestamps: the verify decided `resubmitted` < attempt 2's row < the
     zombie's row < the reconcile started. A run whose timing differs fails loudly instead of passing by
     luck.

  RESULT: PASS means the duplicate happened AND it was detected. The README there states plainly that the
  window is not closed; it is made loud.
- **In chaos** (10b) the 45 s pause in every seed keeps exercising the realistic case, where the heartbeat
  usually wins on waking.

**Alternatives considered.** A real `SIGSTOP` / `docker pause` (cannot be aimed between T3 and the click);
stalling with the heartbeat running (the heartbeat would abort the run on waking: the benign case, not the
window); stalling in the browser (replay has no hook there, and the click is what matters).

**Why.** A limit nobody has seen is a limit nobody believes. The evidence shows the duplicate the design
cannot prevent, and the pass that makes it a page for a human instead of a silent second transfer.

**Date.** 2026-11-14
## D53: Crash right before and right after Submit run in `npm test` with real worker processes; the worker spawner moves to `src/testing/`

(Step 10, plan section 6; the brief's deliverable "integration tests for crash-before and crash-after Submit".)

**Decision.** `src/worker/crashSubmit.db.test.ts` (the `slow` project, D48) runs, for each case, a real worker
CHILD PROCESS with `ROTE_FAULT=before-submit` / `after-submit` that SIGKILLs itself at the point (a real
signal on Linux CI; Windows' `TerminateProcess` locally, exit code 1), then a clean child worker that
recovers the job when its lease expires, verifies it and drains until the job is **settled**, then the
ledger oracle. Lease 5 s / heartbeat 2 s as in the matrix, settle 1 s, reconcile margin 1 s, so each case
takes seconds. Expected, both cases: exactly 1 ledger row, `succeeded`, oracle PASS.
- **before-submit**: T6.4 verify `[0, 0]` → resubmitted → attempt 2 succeeds (the dead attempt `crashed`)
  → the reconcile pass reads 1 match (`reconciled`).
- **after-submit**: T6.4 verify `[1]` → `succeeded` / `already_done` on attempt 1, `confirmationRef` = the
  row, no reconcile due.

The spawner (`startWorker`, `runFaultWorker`, `listenBank`, `workerEnv`, `FAKE_CREDS`, ...) moves from
`scripts/lib/harness.ts` to **`src/testing/workerProcess.ts`**; `crash-matrix.ts` and `verify-scenarios.ts`
import it from there and `scripts/lib/harness.ts` is deleted (`scripts/lib/compose.ts` re-exports
`FAKE_CREDS`). The test binds the mock bank on :4100 (the committed artifacts point there), like the matrix:
the Compose bank must be stopped, which the working agreement already requires for `npm test`. The guard test
counts a file that imports the spawner and starts workers as a Chromium launcher.

**Alternatives considered.** In-process fault flags only (the plan of Day 1; the matrix already proves the
real-signal path, and the brief asks for the tests in `npm test`); relaxed copies of the artifacts on an
ephemeral port (needs the worker entrypoint to take test-only directories; the matrix's path is the one to
test); keeping the spawner under `scripts/` (a test importing from `scripts/` inverts the layering).

**Why.** The brief's two worst cases should fail `npm test` and CI the moment they regress, through the same
entrypoint, signals and recovery that production runs.

**Date.** 2026-11-14


## D54: `scripts/mutation-check`: every planted bug must turn its tests red, in a required CI job; the crash matrix becomes required

(Step 10, plan section 7; step-09 reviewer addition 6; D35's amendment for the matrix.)

**Decision.** `npm run mutation-check` (`scripts/mutation-check.ts`) applies each patch in
`scripts/mutations/` in turn: `git apply --check` (a patch that no longer applies fails the check: "update the
mutant", so the mutants cannot rot), a refusal if a touched file has uncommitted changes, `git apply`, its
test files under vitest with a JSON report (caught = a non-zero exit AND at least one named failing test),
`git apply -R`, then `git diff --exit-code` on the touched files. `evidence/mutation-check/` keeps the
report. The eight mutants:

| # | Step | The planted bug | Caught by |
| --- | --- | --- | --- |
| 01 | 8 (and Step 9's M2) | recovery requeues an expired `committing` job | property tests, unit tests |
| 02 | 8 | T2 extends an expired lease | model vs real |
| 03 | 8 | T6 without the token bump | model vs real |
| 04 | 9 (M1) | one 0-match lookup decides | property tests |
| 05 | 9 (M3) | `[0, 1]` read as not committed | property tests |
| 06 | 9 (M4) | a refusal after Submit is retried | property tests |
| 07 | 10 | the reconcile reads 2+ matches as reconciled | property tests, unit tests |
| 08 | 10 | T4's requeue without `not_before` | model vs real, DB tests |

CI gains a **`mutation-check`** job (ubuntu-24.04, Node 22, a `postgres:17` service; no browser), and the
**`crash-matrix`** job loses `continue-on-error` and runs `--expect step-10` (Step 9's outcomes, plus the
reconcile pass on the resubmit paths, each scenario drained until settled). A red matrix or a surviving
mutant now fails the workflow. Making them *required status checks* on the branch is a repository setting
for its owner; the workflow can only make them fail.

**Alternatives considered.** A mutation-testing tool (Stryker: a new dependency, its own reviewed step, and
thousands of random mutants instead of the bugs these tests exist to catch); mutants as in-script string
replacements, as Step 9's PowerShell check did (they silently stop matching when the code moves; a patch
that no longer applies fails loudly).

**Why.** A property test that cannot fail is worse than none: it reads as proof. Each mutant is a bug the
design argument says is caught; the check proves it is, on every push.

**Date.** 2026-11-14

**Amendment (2026-11-19, Step 12): the patches stay LF in every checkout.** Step 12's first mutation check on
Windows was RESULT: FAIL, 11/12. Mutant 03 was a `STALE PATCH` ("corrupt patch at line 12"), not a surviving
mutant. With `core.autocrlf=true` every patch is CRLF on disk, and patch 03's line 12 is a bare empty context
line. `git apply` accepts that only as `\n`; `\r\n` reads as corrupt. CI (LF) never saw it. `.gitattributes`
now has `scripts/mutations/*.patch text eol=lf`, as `*.sql` already did. The re-run is 12/12
(`evidence/step-12/mutation-check/`; the failed run is in `evidence/step-12/mutation-check-run1-stale-03/`).
Alternatives considered:
- regenerate patch 03 without the bare line, which fixes one file and leaves the trap for the next
  regenerated patch;
- `git apply --ignore-whitespace` in the script, which loosens the check that makes a moved mutant fail
  loudly.

## D55: The reconcile pass covers every terminal job a verify once read [0, 0] on: 1 row expected for `succeeded`, 0 for `failed` / `business_outcome`; `unrecorded_commit_suspected` (amends D50, D51)

(Step 10b; the reviewer decisions on 10a, decision 2, 2026-11-14.)

**Decision.** D50 re-read only a job that **succeeded** after a resubmit. A zombie's late click can also land on a
job that ended **failed** or **business_outcome** after a resubmit: 1 ledger row against a job that says no money
moved (the oracle's UNRECORDED_COMMIT), and nothing looked again. So:
- **Marking.** Every terminal transition to `succeeded`, `failed` or `business_outcome` of a job with a `[0, 0]`
  verify sets `reconcile_after = now() + lease + settle + margin`: T4 (`COMPLETE_JOB_SQL`), **T6.2**
  (`RECOVER_JOB_SQL`, `$7`: the last attempt's worker died before its intent) and T7 (`VERIFY_RESULT_SQL`). The
  trigger decisions are `RECONCILE_TRIGGERS` = `resubmitted`, `exhausted`, `not_committed_final`; the SQL lists
  are generated from that constant and `RECONCILABLE_STATES` (`complete.ts`), so the model, the SQL and the
  mutants share one source. T7 passes its own decision (`$10`), because `exhausted` / `not_committed_final` are
  the `[0, 0]` read that ends the job. `needs_human` is never marked: a human owns it already.
- **The expected count** is the job's own promise (`reconcileExpectedMatches`): **1 for `succeeded`, 0 for
  `failed` / `business_outcome`**. `reconcileDecision` takes the claimed state (`jobState`):

  | job state | lookup | decision | job |
  | --- | --- | --- | --- |
  | succeeded | 1 | `reconciled` | stays succeeded |
  | succeeded | 2+ | `duplicate_suspected` | needs_human; `duplicates_detected_total` + 1 |
  | succeeded | 0 | `reconcile_unreadable` | needs_human |
  | failed / business_outcome | 0 | `reconciled` | stays in its state |
  | failed / business_outcome | 1+ | **`unrecorded_commit_suspected`** | needs_human; **`unrecorded_commits_detected_total`** + 1; an error-level log line |
  | any | unreadable | `reconcile_unreadable` | needs_human |
  | any | unavailable | `reconcile_deferred` (budget spent: `reconcile_unreadable`) | stays / needs_human |
- **R1, R2 and the batch** take the three states: the claim returns the state it claimed the job in; R2 is
  fenced on `state IN (succeeded, failed, business_outcome) AND ($4 = state OR $4 = 'needs_human')`, so no
  caller can turn a failed job into a succeeded one; `rote reconcile --since` reads all three and reports each
  job's state; its `flagged` count includes the new decision.
- **Migration `0005_reconcile_terminal.sql`** (0004 is applied everywhere and never edited): the decision
  `unrecorded_commit_suspected` in both CHECKs, and the partial index `jobs_reconcile_due` over the three states.
- The one exception to terminal finality widens accordingly: a reconcile's flag moves `succeeded`, `failed` or
  `business_outcome` to `needs_human`; its claim and deferral bump the token on a terminal job. `settled`
  (`GET /jobs/:id`) is unchanged in form (terminal, and no reconcile due) and now also covers those jobs.

**Beyond the decision as written: `exhausted` and `not_committed_final` are triggers too.** Decision 2 says "a
job with a `resubmitted` verification". The same hazard exists with no resubmit: on the **last** attempt, T6.4
claims an expired `committing` job, the verify reads `[0, 0]` and decides `exhausted` (failed) while that
attempt's own worker is still frozen after its intent; it wakes and clicks, and the job says failed with 1 row.
And with a history lag over the settle period (D47) a `[0, 0]` that ends a job (`exhausted`,
`not_committed_final`) can simply be wrong. The property tests show it: with `RECONCILE_TRIGGERS =
["resubmitted"]` (mutant 10) the deterministic test "why `exhausted` is a trigger too" fails and property 10
finds silent unrecorded commits. Reverting to the narrow rule is the one-line mutant; it costs one history read
per job that ended after a `[0, 0]`, which is rare.

**Tests.** Unit: every row above, the expected counts, a non-reconcilable state refused, `jobSettled` on failed
jobs. Property: property 4's exception is the flag from any of the three states; **property 10** (after the
drain, no unrecorded commit stays silently failed / business_outcome unless its row became visible only after
the reconcile's read); property 9 with the batch closes both; "property 10's cases are real" (fast-check reaches
`unrecorded_commit_suspected`, and every unrecorded commit had a `[0, 0]` verify); a new scenario template
(`zombieThenNotSucceededArb`); deterministic: **the reviewer's case** (a resubmitted job that ends failed, then
the zombie's row → `unrecorded_commit_suspected`), the same after a refusal and after T6.2, the no-zombie case
(`reconciled [0]`, stays failed), the `exhausted` case, and the honest limit closed by the batch. Model vs real:
the reconcile family starts from succeeded, failed, business_outcome (each after a resubmit) or a T7
`exhausted`; R2 per state, `unrecorded_commit_suspected`, and a "wrong state" R2 that both must refuse as
`illegal_transition`; R1's claimed state compared. DB: T4 failed / business_outcome after a resubmit marked, a
plain failure not marked, T6.2 marked, T7 `exhausted` / `not_committed_final` marked and `escalated` not; R1 on a
failed job; R2 0 → reconciled, 1 → flagged with the metric and the log line; R2's guard; the batch; 0005's
CHECKs and index. Integration (real lookup, real bank): a resubmitted job whose attempt 2 ended failed plus a
zombie's row → `unrecorded_commit_suspected`, the oracle's UNRECORDED_COMMIT turned into a listed needs_human.
Mutants **09** (1+ matches on a failed job read as reconciled) and **10** (the narrow trigger rule) join D54's
check; 03, 07 and 08 were regenerated (their context moved).

**Alternatives considered.**
- Exactly the decision's rule (`resubmitted` only): leaves the last-attempt T6.4 path silent (above).
- Reconcile every failed / business_outcome job: a history read per failure, most of which never reached the
  intent; only a `[0, 0]` verify means a clicker may still be alive.
- Also reconcile `needs_human`: a human already owns the job and reads the history anyway.
- Edit 0004 instead of adding 0005: forbidden (forward-only; 0004 is applied on every database that ran 10a).

**Why.** A job that says "no money moved" is a claim about the bank as strong as "it moved once"; when a frozen
worker could still have clicked, the system must look again and say so as loudly as a duplicate.

**Date.** 2026-11-17

## D56: Chaos at scale: three families with explicit expectations, seeded bank faults, a drain until settled, the post-kill snapshot, and an unattended, resumable seed runner

(Step 10b; plan sections 4–5; step-10 reviewer decisions 1, 7 and 8; "What 10b must do" 1–2.)

**Decision.**
- **Families** (`src/chaos/families.ts`, reviewer decision 7). Each states the final states it allows, and
  the judge (`judgeFamily`) fails a run on anything else, whatever the oracle says:

  | Family | Faults | Allowed final states |
  | --- | --- | --- |
  | `standard` | a kill every 5–15 s, one 45 s `docker pause` | `succeeded` (`success` / `already_done`); `failed` only when kills alone used up the attempts (`lease_expired`: T6.2; `not_committed_attempts_exhausted`: a last-attempt `[0, 0]`). **No `needs_human` at all**, a reconcile's flag included |
  | `bank-fault-only` (`--bank-fault --no-kills`) | the bank down 30 s and slow (2 s per request) 60 s; no kills, no pause | `succeeded` only: 0 failed, 0 needs_human |
  | `bank-fault-kills` (`--bank-fault`) | both of the above at once | `succeeded` only: 0 failed, 0 needs_human |

  Every family also requires the oracle's PASS (0 DUPLICATE, 0 LOST, 0 UNRECORDED_COMMIT, 0 MISMATCH, 0
  ORPHAN), every job **settled**, no credential in any output and no OOM kill. A bank family also requires
  that all four bank controls were applied and that the outage hit work (a requeue after a failure, or a
  deferral); otherwise it fails as **vacuous**. The zombie window is not a chaos family (a pause cannot be
  aimed between the intent and the click): it is `verify-scenarios --family zombie` (D52), whose judge states
  its one expected duplicate and its detection.
- **Bank faults** (`buildBankFaults`, plan section 4): `/control/errors/on` for 30 s and
  `/control/latency/2000` for 60 s, in disjoint halves of the window, the order and offsets seeded from a
  separate stream (`seed xor 0x9e3779b9`), so a seed's kills and pause are identical with or without them.
  They need a window of at least 150 s. The harness clears the bank's knobs at the start and the end.
- **Drain until settled** (D50, D55): the drain waits until every job is `jobSettled` (terminal, and its
  reconcile done if one was due), not just terminal; a job still not settled after the drain fails the run.
- **The snapshot fix** (REPO_NOTES Step 8): around each kill or pause the harness reads the victim's held
  jobs before the Docker call AND again right after it returns; `orphanedBy` uses the second read (a dead or
  frozen container cannot move its rows, and recovery needs a full lease). Both reads are in `events.jsonl`;
  `check.txt` counts the events where they differ.
- **`summary.json`** per run (`SeedSummary`, `src/chaos/tally.ts`): the code version (`git rev-parse`), the
  timings, the oracle's counts, the final states, needs_human and failed jobs (with their attempts), the
  recovery kinds (decision 8, counted from the rows by `recoveryKinds`), the worker protections, the family
  judge's problems. Written last, also when the run throws (`completed: false`).
- **`scripts/chaos-seeds.ts`** (`npm run chaos-seeds -- --seeds 20 --jobs 500`, reviewer decision 1): draws
  every seed up front into `<out>/seeds.json`; runs each as its own child process (`chaos.ts`, the standard
  family, `--gzip-logs`) into `<out>/seed-NN-<seed>/`; skips a seed whose folder has a `summary.json` (resume);
  sets aside, never deletes, a folder without one (`.interrupted-<time>`); rewrites `tally.md` / `tally.json`
  after every seed; never runs the test suite (a guard test reads its source); stops the whole stack at the end
  and on Ctrl-C (unpausing first). A larger `--seeds` later keeps the saved seeds and appends new ones, so the
  2 seeds of this step are seeds 1–2 of the builder's 20; a different `--jobs` / `--workers` / `--duration` /
  `--drain-timeout` is refused (one tally, one configuration). `--rerun <i>` re-runs one investigated seed.
- **Size**: 500 jobs, 4 workers, a schedule of 1.6 s per job (800 s: about 80 kills and the 45 s pause), a
  15-minute drain timeout. **Evidence size**: `compose-logs.txt.gz` (gzip) for the batch's seeds.

**Measured** (a 100-job smoke run before the commit, not kept as evidence): 1.44 s per job with kills, so 1.6 s per job keeps the kills going until the work is done; one kill in 15 already showed the pre-kill read one step behind (`running` before, `committing` after: the job wrote its intent in between). The committed runs are listed in `docs/plans/step-10.md` "Built: Step 10b".

**Alternatives considered.**
- One judge for every family (the oracle + "no needs_human"): the bank families' "0 failed" and the
  standard family's tolerated kill-caused failures could not both be stated.
- Bank events on the main PRNG stream: every committed seed's kills would move.
- The batch inside one process: one seed's crash or leak would take the batch down; a child per seed also
  releases its memory.
- Deleting an interrupted seed's partial folder: evidence is never deleted; it is set aside and listed.
- Uncompressed compose logs: about 12 MB per 500-job seed, 240 MB for 20.

**Why.** "0 duplicates, 0 lost" over 20 seeds is only worth something if a seed can fail for the right
reason, be found, and be re-run unchanged; and if each scenario says in advance what it expects.

**Date.** 2026-11-17

**Amended by D60** (2026-11-18): `chaos-seeds` has no default `--out` and refuses a folder whose finished seeds carry another commit's stamp: one batch, one commit.

## D57: Two budgets: attempts are the job's own failures, crashes are worker deaths before the intent (capped, `crash_limit`) (amends D21, D49, D55, D56)

(Step 10b; the reviewer decision during 10b on the bank-fault+kills failure, 2026-11-17: option 1.)

**What failed.** The first `bank-fault-kills` run (seed 41379566, 100 jobs,
`evidence/chaos/bank-fault-kills-seed-41379566/`) had 0 duplicates, 0 lost and 0 needs_human, but **2 jobs ended
`failed` with 0 rows**: `076e7ccd` (attempts `1:crashed 2:crashed 3:failure`) and `93c77857` (`1:crashed
2:failure 3:crashed`, failed / `lease_expired`). Since Step 8 every crash requeue (T6.1) used one of the job's 3
attempts, so two kills plus one bank-outage failure exhausted a job that had failed once on its own. The outage
alone fails nothing (`bank-fault-only`, seed 2130356189: 0 failed): the backoff (D49) is sized for the job's own
failures, and kills were eating the same budget.

**Decision.** A job has two budgets.
- **Attempts** (`max_attempts`, default 3) are the job's **own failures**: a run that failed before its intent
  (T4: requeued with the backoff, or failed), or an attempt that reached its intent and was verified not
  committed (T7 `resubmitted` / `exhausted`). The job's own attempts = `attempt − crashes`
  (`ownAttempts`); `jobs.attempt` still counts every lease, because `job_attempts.attempt` is the lease's number
  (unique per job).
- **Crashes** (`max_crashes`, **default 5**) are **worker deaths before the intent**: a lease that expired in
  `running`, recovered by T6.1. They use no attempt. Only these count: a lease that expires **after** the intent
  (`committing`: T6.4; `verifying`: T6.5–T6.7) goes through verify exactly as before, and its attempt stays one of
  the job's own. The pure `recoveryAction` says which (`crash: true` on T6.1 / T6.2 only), and
  `RECOVER_JOB_SQL` adds it (`crashes = crashes + $8`).
- **The cap.** The crash that reaches `max_crashes` fails the job with outcome **`crash_limit`** (T6.2), not
  `lease_expired`, so a poison job (one that kills every worker that runs it) is visible as such. Step 8's T6.2
  (`lease_expired` on the last attempt) no longer exists; old rows keep their label.
- **Configurable** per job like `max_attempts`: `EnqueueInput.maxCrashes` (default `DEFAULT_MAX_CRASHES` = 5, the
  column default), stored as `jobs.max_crashes` (1–20). `GET /jobs/:id` shows `crashes` and `maxCrashes`.
- **Migration `0006_crash_budget.sql`** (0001–0005 are never edited): the two columns; `jobs_crashes_are_leases`
  (`crashes <= attempt`); 0001's `jobs_queued_has_attempts_left` re-stated as `attempt − crashes < max_attempts`
  (same name), plus `jobs_queued_under_crash_cap` (`crashes < max_crashes`): every queued job is still
  dequeueable (reviewer decision 6 of Step 5). The dequeue's pick repeats both.

**Beyond the decision as written (for the reviewer).**
- **Verify counts own attempts too.** `verifyDecision`'s `[0, 0]` → `resubmitted` / `exhausted` uses
  `ownAttempts(attempt, crashes)`. Otherwise a job with 2 crashes whose third lease reached its intent and read
  `[0, 0]` would be failed `exhausted` after **one** own failure, which the reviewer's new property forbids
  (the deterministic test "verify counts own attempts too"). The verify path itself is unchanged.
- **The backoff is keyed on the own attempt that failed** (D49's table now reads "own attempt that failed"):
  crashes before a failure do not lengthen the wait. The bank-outage property (property 7) is unchanged (it has
  no crashes).
- **The `standard` chaos family** (D56) allowed `failed/lease_expired` ("kills alone used up its attempts").
  That cannot happen any more; it now allows `failed/crash_limit` (five kills on one job before its intent) and,
  as before, `failed/not_committed_attempts_exhausted`. The bank-fault families still allow no `failed` at all,
  `crash_limit` included.

**Tests.** Unit: `ownAttempts`; T6.1 on the last own attempt requeues (the run's two jobs' sequences), the cap
fails / `crash_limit`, T6.4–T6.7 are never crashes; an exhaustive "never queued outside both budgets" sweep;
`jobOutcomeFor` and `verifyDecision` on own attempts. **Property 11** (the reviewer's): *a job is never failed by
fewer than `max_attempts` own failures unless it hit the crash cap*, with leases and crashes counted by the
**simulation** from the transitions (a dequeue; a recovery of a `running` lease with the token bumped), never
from the model's counters, over the Step 9/10 sequences (cap 5) and new crash-heavy ones (caps 1–5: lease runs
of crash / failure / throw / ok, and poison-job loops); "property 11's cases are real" (fast-check reaches
`crash_limit`, and a job that crashed `max_attempts` times or more still succeeds); property 4's queued check in
both budgets; deterministic replays of the run's two failed jobs (both now queued, then succeed on lease 4), own
failures still failing at 3 with crashes between them, the cap at 5 and at 2, a post-intent expiry that is not a
crash, and D55's T6.2 case re-pointed at the cap (`maxCrashes: 1`). The model mirrors 0006 and throws where
Postgres would refuse T6. **Model vs real** compares `crashes` after every command; the first family draws
`max_crashes` from 1, 2, 5, and "recover:T6.2" (now `crash_limit`) and "a lease past `max_attempts`" must both
happen. DB: T6.1 / T6.2 rows and notes, the CHECKs. **Mutant 11** (`11-crash-requeue-uses-an-attempt.patch`:
T6.1 not counted as a crash, so the dead lease uses an attempt again) joins D54's check; 01 and 03 were
regenerated (their context moved).

**Alternatives considered.**
- **More attempts** (`max_attempts` 5): the outage's retries and the kills still share one budget, so enough
  kills fail a job anyway, and a genuinely failing job takes longer to give up.
- **No cap on crashes**: a job that crashes its worker every time (a browser-killing page, a memory blow-up)
  would cycle forever, taking a worker down each time.
- **Counting crashes in `attempt` and attempts separately** (renaming the lease counter): `job_attempts.attempt`
  is the lease's number and unique per job; rewriting it would change every existing row's meaning.
- **A worker-side setting for the cap** (an env var): different workers could disagree, and the queued CHECK
  could not state it; a column can.
- **Counting a post-intent expiry as a crash too**: that lease reached its intent and is verified; whether it
  used an attempt is verify's call (`resubmitted` counts it), as the reviewer specified.

**Why.** The retry budget exists for what the job and the bank do; a worker dying is the fleet's problem, and
the fleet must not charge it to the job, while still stopping a job that keeps killing its workers.

**Date.** 2026-11-17

**Amended by D58** (2026-11-18): every worker death now counts against the one crash budget, the deaths after the intent too; the deaths before it are also counted in `jobs.lease_crashes`, which is what own attempts subtract.

## D58: One crash budget per job: every worker death counts, before the intent and during verify; at the cap, `failed` before an intent, `needs_human` after one; the standard family's attributed escalation (amends D45, D56, D57)

(Step 10b; the reviewer decision during 10b, 2026-11-18: "Both", with details 1–5.)

**What failed.** The 2-seed proof of the 500-job batch (`evidence/chaos/day2-exit/`, `ee6589b`) was RESULT: FAIL,
1 of 2. Seed 2080386450 had ok=500, 0 duplicates and 0 lost, but job `1ba81fdf` ended `needs_human` /
`verify_exhausted`. Its worker was killed 2.5 s after the commit intent, then each of its three verifiers was
killed mid-verify, and D45's cap of 3 dead verify phases escalated it. Its transfer had happened once. At chaos's
kill rate 20–27% of verify phases die, so three in a row is ~1% of verify cycles, and a 20-seed batch should
expect 1–2.5 such jobs. D57 had capped deaths before the intent at 5 and left the verify cap at 3: two caps for
the same kind of bad luck.

**Decision.**
- **One budget** (`jobs.crashes`, `max_crashes` default 5, per job): every worker death on the job counts.
  That covers a lease that expired in `running` (T6.1 / T6.2), in `committing` (T6.4: the attempt's own worker
  died after its intent) and in a verify phase that died (T6.5 / T6.6). A deferred or handed-off verify ended on
  purpose (T6.7) and is not a death. A reconciler's death on a terminal job is not counted either: the budget
  guards active work. Step 9's separate cap of 3 dead verify phases is gone (`MAX_VERIFY_PHASES` removed). The
  pure `recoveryAction` marks each action `crash`. `RECOVER_JOB_SQL` (`$8`) and `CLAIM_TO_VERIFY_SQL` (`$7`)
  add it.
- **At the cap**: before any intent → `failed` / `crash_limit` (T6.2, as D57). After an intent (`committing` or
  `verifying`) → **`needs_human` / `crash_limit`** (T6.6): the Submit may have committed, so it is never
  `failed`. `verify_exhausted` is no longer produced. `crash_limit` joins `REVERIFIABLE_OUTCOMES`, taking over
  `verify_exhausted`'s role (`rote jobs reverify`).
- **Own attempts** stay `attempt` minus the deaths before the intent. Since a verifier's death is not one of the
  job's leases, those get their own column: **`jobs.lease_crashes`** (T6.1 / T6.2; `RecoveryAction.leaseCrash`,
  `RECOVER_JOB_SQL` `$9`). `jobOutcomeFor`, `verifyDecision` and the backoff key read it (`leaseCrashes`).
- **Migration `0007_one_crash_budget.sql`**: `lease_crashes` (backfilled from `crashes`: until 0007 every crash was
  a lease crash). 0006's `jobs_crashes_are_leases` is replaced by `jobs_lease_crashes_are_leases` (`lease_crashes
  <= attempt`) and `jobs_lease_crashes_are_crashes` (`lease_crashes <= crashes`). One lease can now carry several
  deaths (its own, and its verifiers'). `jobs_queued_has_attempts_left` becomes `attempt - lease_crashes <
  max_attempts`. `jobs_queued_under_crash_cap` is unchanged.
- **The standard family's attributed escalation** (decision 3; `src/chaos/attribution.ts`). A `needs_human` /
  `crash_limit` job is accepted only if every death in its history matches a scheduled `kill` or `pause` of that
  worker's replica in `events.jsonl`, AND the ledger has at most 1 row for its `memo_key`. A death is a row
  recovery closed with its note: an attempt, or a verify phase, `crashed` or re-labelled `lease_lost`. It matches
  the event that hit the holder's hostname between the row's `started_at` and the recovery (±2 s of clock slack).
  The death rows must also number exactly `jobs.crashes`. Any other `needs_human` still fails the run, and the
  bank-fault families accept none. `check.txt` lists every death and its event. `summary.json` carries
  `escalatedByCrashCapAttributed`. The seed's result is "PASS with N escalated by crash cap (attributed)", and the
  batch's is `RESULT: PASS WITH N ESCALATION(S) BY CRASH CAP (ATTRIBUTED)`. The tally lists each such job with its
  kill timestamps. It is **never a plain pass**: `chaos.ts` and `chaos-seeds.ts` exit 3 on it, 0 only on a plain
  PASS, 1 on FAIL.

**How the build reads the decision** (for the reviewer): the death of the attempt's own worker after its intent
(T6.4) counts, because decision 2 names `committing` as a state the cap can be hit in. A reconciler's death does
not count. `crash_limit` after the intent is reverifiable.

**Tests.** Unit: every recovery row with the shared counter (T6.4 / T6.5 deaths, T6.6 at the cap from
`committing` and `verifying`, T6.7 never a death even at the cap). An exhaustive sweep: escalation or failure
only at the cap, `failed` only before an intent, a death on every recovery but a resume, a lease crash only from
`running`. **Property 11, extended**: *a job is never failed or escalated by worker deaths before max_crashes of
them*, plus never failed by fewer than max_attempts own failures, and never failed past its intent. The deaths
are counted by the simulation in its recovery step, from the job as it was before (an expired active lease, unless
its newest verify phase was deferred or handed off). The crash scenarios add the dead-verifier template.
"Property 11's cases are real" reaches both `failed` / `crash_limit` and `needs_human` / `crash_limit`.
Deterministic: **the chaos job replayed** (its worker and three verifiers killed: 4 deaths, now verified and
`already_done`), the fifth death escalating, caps of 2 and 1, and lease crashes plus verifier deaths adding up.
Step 9's "three verifiers die" now continues to a decision. Model vs real compares `lease_crashes` too. The verify
family draws `max_crashes` from 1, 2, 5 and has a third start, an already-expired commit, so `recover:T6.6` is
reached. DB: T6.4 / T6.5 counts, T6.6 at the cap from both states, the 0007 CHECKs, a resume that is not a death.
Chaos: the attribution on the real seed-1 job (its four deaths matched to the kills at 139.5 s, 170.3 s,
212.1 s and 242.1 s), the matching rule, the family judge's exception and the tally's listing. **Mutant 12**
(`12-verify-deaths-separate-low-cap.patch`: 3 dead verify phases escalate again) is caught by property 11, the
chaos replay and the unit rows. Mutant 11 now plants its bug in `leaseCrash`; 01 and 03 were regenerated.

**Alternatives considered.**
- **Raise the separate verify cap to 5** (the recommendation in the open question): two counters for one kind of
  event, and a job could still take 5 deaths before its intent and 5 more after it.
- **Count only verifier deaths, not the attempt's own death after its intent**: decision 2 names `committing`,
  and "every worker death" reads plainly.
- **Keep one counter and derive own attempts from `job_attempts`**: a subquery in the dequeue and in every T4,
  instead of one column the CHECKs can state.
- **Accept `needs_human` / `crash_limit` in the judge without attribution**: an escalation that no scheduled
  kill explains could be a real defect (a worker crashing on its own).

**Why.** A worker death is the fleet's event, whenever it happens; one budget, one cap, and one meaning of
`crash_limit` (with the job's state saying whether money may have moved) are simpler to operate and to reason
about. The judge's exception keeps the standard family strict: only deaths the schedule itself caused may send a
job to a human, and each such job is named.

**Date.** 2026-11-18

**Amended by D59** (2026-11-18): the reviewer confirmed the three readings above. A reconciler's death stays out of `jobs.crashes`, but is counted apart (`jobs.reconcile_crashes`) and capped.

## D59: A reconciler's deaths are counted apart from the job's crash budget; at the cap the workers' pass abandons the reconcile (`reconcile_abandoned`), and `rote reconcile --since` still covers it (amends D50, D51, D58)

(Step 10b; the reviewer's confirmation of the D58 readings, 2026-11-18, reading 2; then the reviewer's decision on
its two judgement calls: both approved, with the `reconcile` status added.)

**Context.** D58 counts every worker death against the job's one crash budget, but not a reconciler's: the
job's own work is over, and a reconcile only reads the bank's history. The reviewer confirmed that reading and
added that a reconciler's deaths must still be counted, so a job whose reconcilers keep dying cannot loop
forever.

**Decision.**
- **A separate counter**: `jobs.reconcile_crashes` (migration `0008_reconcile_abandoned.sql`). A reconciler's
  death is its reconcile phase left open with its lease expired. The claim that closes that phase `crashed` (the
  workers' pass, R1, or the batch's claim by id) adds 1. `jobs.crashes` is never touched by a reconcile.
- **The cap is the job's `max_crashes`** (default 5): the same number as the job's crash budget, counted apart.
- **R3, abandon** (the pure `reconcileClaimAction`): when the workers' pass claims a due job whose
  `reconcile_crashes` (with the death this claim closes) has reached `max_crashes`, it does not lease it. It sets
  `reconcile_abandoned_at`, bumps the fencing token (so a paused reconciler's late R2 is fenced out as
  `lease_lost`, never mistaken for an illegal transition) and releases the lease. The job's state, outcome,
  result and error are kept. The worker logs it at error level ("reconcile: ABANDONED ...") and counts it
  (`reconcile_abandoned_total`), then takes the next due job in the same transaction.
- **The pass never claims an abandoned job again** (`RECONCILE_CLAIM_SQL`: `reconcile_abandoned_at IS NULL`; the
  due index says so too).
- **The batch still covers it**: `rote reconcile --since` claims by id regardless of `reconciled_at` and of
  `reconcile_abandoned_at`. It counts any death it finds but never abandons. Its R2 decides as usual
  (`reconciled_at` set, or a flag to `needs_human`); `reconcile_abandoned_at` stays as the record. The batch's
  log line shows `wasAbandonedAt`.
- **Settled**: an abandoned job is settled (`jobSettled`). The pass is done with it, and only an operator's
  batch can still flag it. Otherwise `GET /jobs/:id` would say `settled: false` forever and a polling client
  would spin.
- **`GET /jobs/:id` says which kind of settled** (the reviewer's addition): `reconcile` is `none` (never
  marked), `pending` (marked, not decided yet), `reconciled` (the history agreed with the job's state),
  `flagged` (a reconcile moved it to `needs_human`: `duplicate_suspected`, `unrecorded_commit_suspected`,
  `reconcile_unreadable`) or `abandoned` (the pass gave up; nothing decided yet). This is the pure
  `reconcileStatus`; a decision by the batch after an abandonment wins. A client can then tell `settled` and
  confirmed from `settled` and `abandoned`, which means **no automatic check will run again, but the
  end-of-day `rote reconcile --since` still can**. The view also gains `reconcileCrashes`,
  `reconcileAbandonedAt` and `leaseCrashes` (missing since D58).
- **0008's CHECKs**: `reconcile_abandoned_at` only at the cap (`reconcile_crashes >= max_crashes`) and only on a
  job the pass was marked for (`reconcile_after IS NOT NULL`).
- **Chaos**: an abandoned job fails every family. The zombie check did not run on it; `check.txt` names it and
  says to run the batch.

**Tests.** Unit: `reconcileClaimAction` (below the cap, at it, the batch never abandons, a death only when a
phase was open), `jobSettled` with `reconcile_abandoned_at`, and `reconcileStatus` for each of its five values.
API: `GET /jobs/:id` returns `reconcile` and the new counts. DB: five reconciler deaths are counted on the job
and not in `crashes`. At the fifth, the pass abandons: the state is kept, the token is bumped, the lease is
released, the metric and the error log fire. The pass never claims the job again, the last dead reconciler's
late R2 is fenced (`lease_lost`), and the batch still reconciles it. Also: the batch counts a death it finds and
does not abandon, and 0008's CHECKs and index. Model: `modelReconcileClaim` / `modelReconcileClaimJob` mirror it.
Model vs real: the reconcile family draws `max_crashes` from 1, 2 and 5, and its prefix adds up to two dead
reconcilers. Without them 160 random sequences never reached the cap. It compares `reconcile_crashes` and the
mark after every command, checks that the pass abandoned the same jobs on its way, and requires `R1:abandoned`. Properties 8 and 10 exempt a job whose pass was abandoned, and property 8 also checks
that an abandonment only ever follows `max_crashes` dead reconcile phases, with `reconcile_crashes` equal to
them. Property 9 (the batch) holds without that exemption. Reading 3 is pinned too: reverify moves
`needs_human` / `crash_limit` and refuses `failed` / `crash_limit`. A deterministic run: a reconciler dies twice under a cap of 2, the drain's pass
abandons the job, which stays `succeeded` and settled with its own crash count unchanged, and the end-of-day
batch reconciles it.

**Alternatives considered.**
- **Count reconciler deaths in `jobs.crashes`**: rejected by the reviewer. The job's budget guards its own work,
  which is over.
- **A separate fixed cap of 5, or a new `max_reconcile_crashes` column**: one more knob. Reusing `max_crashes`
  keeps "how many deaths before we stop" one number per job, and lets the tests reach the cap with small caps.
- **Abandoned = not settled**: the chaos drain and the crash matrix would wait for their timeouts, and API
  clients polling `settled` would spin. The mark plus the judge's check says it plainly instead.
- **Abandon in the batch too**: the batch is the operator's explicit request; it must still re-read the job.

**Why.** A reconcile that keeps dying is a fleet problem, not the job's, so it must not touch the job's state or
budget. It must also not loop silently: the pass stops, says so in a log line and a metric, and leaves the job to
the end-of-day batch, which exists for exactly the jobs the pass could not decide.

**Date.** 2026-11-18

## D60: One batch, one commit: `chaos-seeds` needs `--out` and refuses a folder whose finished seeds carry another commit; the randomized tests print how often each path was reached (amends D56)

(Step 10b; the reviewer's change to chaos-seeds, 2026-11-18, and the optional coverage counts.)

**Context.** `chaos-seeds` defaulted to `evidence/chaos/day2-exit`, the folder that holds the run that failed
before D58, and it resumed any folder whatever code had produced its seeds. An overnight run could therefore mix
into the failing run or into an older one, giving one tally over several versions of the code. Separately, model
vs real had never reached the reconcile cap until D59 added dead reconcilers to its prefix, and nothing in the
log would have shown it.

**Decision.**
- **`--out` is required** (`requireOut`, `src/chaos/batchCommit.ts`). There is no default folder, and a flag in
  its place is refused.
- **One batch, one commit.** Before it writes anything, `chaos-seeds` reads the stamp of every finished seed in
  the folder (`seed-NN-<seed>/summary.json` `commit`). If any differs from this tree's stamp, it prints both and
  exits 2 (`batchCommitConflict`). Set-aside folders and an interrupted seed with no summary are not read. The
  stamp is one definition, `scripts/lib/git.ts` (`gitCommitStamp`, used by `chaos.ts` too): the short HEAD, plus
  `+dirty` when a tracked file differs. Stamps are compared whole, so a dirty tree never resumes a clean batch.
- **The consequence for the overnight batch.** `evidence/chaos/day2-exit-after-d58/` holds seeds finished on
  `d84b556`, so the rule refuses it on any later commit, which is the rule working. The 20-seed batch goes to a
  new folder, `evidence/chaos/day2-exit-final/`, which starts with `day2-exit-after-d58`'s `seeds.json`: seeds
  1–2 are the same seeds, and all 20 run on one commit. Resuming needs the same commit, so the folder is
  committed only after the batch has finished.
- **Coverage counts** (`src/testing/coverage.ts`). The property tests' coverage test and model vs real print
  how often each path was reached, then name the watched paths that were not reached. The counts go straight to
  stdout, because vitest's default reporter hides a passing test's console output, and so they are in every
  `npm test` log. The first print found the same kind of gap again: the property tests' 4000 random sequences
  never reach the reconcile cap. **Property 12** (D59) gets its own scenarios: a job that ended after a
  `[0, 0]` verify, then 0–5 dead reconcilers under caps of 1–5, 2000 runs. It requires an abandonment
  (403 in 2000), a reconcile decided after deaths (407), and checks that a terminal job's own crash counts never
  move. It also checks that an abandoned duplicate or unrecorded commit (35) is flagged by the end-of-day batch.

**Tests.** `src/chaos/batchCommit.test.ts`: `requireOut`; the conflict (none, a resume, another commit naming
its seeds, dirty versus clean); `finishedSeedCommits` on a temp folder (skipping set-aside and interrupted
seeds). The real script is run twice and must exit 2 without writing: once without `--out`, and once on a
folder with a seed from another commit (`seeds.json` not extended, no tally or runner log written).
`src/testing/coverage.test.ts`: the format.

**Alternatives considered.**
- **Compare only the commit hash, ignoring `+dirty`**: a dirty tree is not the code the commit names.
- **Allow mixing, with the commit per seed in the tally** (as before): visible, but one tally should judge one
  version of the code.
- **Coverage counts in a file**: only someone who opens it sees them. Printing puts them in the log that is
  read anyway.

**Why.** A tally is a claim about one version of the code. The runner now makes that claim checkable instead of
trusting the operator to pick a fresh folder, and the randomized tests now say what they actually exercised.

**Date.** 2026-11-18

## D61: Dependency upgrades: named packages only, a 7-day cooling-off (`--before`), one commit per group, and Playwright held by its own rule

(Step 12; `docs/plans/step-12.md`; the reviewer's Step 12 instruction, 2026-11-19.)

**Context.** `npm audit` on `main` (`0fa700f`) reported 8 findings: 1 critical, 4 high, 3 moderate.
- Runtime: `proxy-addr`, `body-parser`, `qs` (all under Express 5.2.1) and `zod`.
- Dev: `vitest`, `@vitest/mocker`, `vite`, `source-map-js`.

CLAUDE.md forbids `npm audit fix` and gives upgrades their own reviewed step. Every fixed version turned out to
be inside the range its parent already declares, so no major bump was needed. Two facts shaped how the
upgrades were made:
- `npm outdated` showed Playwright's "Wanted" as 1.65.1 (`^1.62.1` allows it), so a plain `npm update`
  would have changed the browser build and the worker image's base tag.
- `source-map-js` 1.2.3 and 1.2.4 were published the day before and the day of the step. zod's 4.6.6 release
  note reports malicious commits pushed with a stolen credential (reverted, never published).

**Decision.**
- **Named packages only.** Every change is `npm install <pkg>@<version>` (a direct dependency, raising its
  floor) or `npm update <transitive…>` (a transitive one, lockfile only). Never a bare `npm update`, never
  `npm audit fix` with or without `--force`.
- **A 7-day cooling-off.** Every resolution runs with `--before=<today − 7 days>`, so npm never picks a
  version published in the last week. It is applied per command; nothing is written to `.npmrc`. If a fix
  only exists in a younger version, the finding is listed as open with its date, and the reviewer decides.
- **Groups, one commit each, each after a full `npm test`** and a typecheck: dev first, then runtime; audit
  fixes before the in-range refresh. Each commit's lockfile diff (`group-N-lockdiff.txt`: every package path,
  old → new, dev or runtime) and its test log go in `evidence/step-12/`.
- **A direct dependency's floor moves to the fixed version** (`zod ^4.6.7`, `vitest ^4.1.12`), so a fresh
  resolve cannot land on a vulnerable version. Transitives are fixed in the lockfile only; their parents'
  ranges already allow the fix.
- **Held for a reviewed step of their own:**
  - **Playwright, in any direction.** It pins the base image (`Dockerfile` `ARG PLAYWRIGHT_VERSION`, D28),
    the worker's startup check and CI's browser.
  - **Any major on runtime code.**
  - **A minor that changes logging or error output on a redaction path.** Express 5.3.0's default error
    handler logs the full error object, and a body-parser error carries the raw body. 5.2.1's ranges already
    take every fix.
- **The proof** is on the final commit: `npm ci` from an empty `node_modules`, `npm test` ×3, typecheck, the
  crash matrix at 5/2, the mutation check, one standard chaos run on the rebuilt image, and `npm audit` after.

**Alternatives considered.**
- **`npm audit fix`** (no `--force`): it would fix the same 8, but it resolves each fix to the newest
  version in range. Here that is `source-map-js` 1.2.4, published that day. It gives no per-group commits
  either, and CLAUDE.md forbids it anyway. (Not run, so this is npm's documented behaviour, not a measured
  result.)
- **`overrides` in `package.json`** to pin transitives: permanent and easy to forget, and not needed when the
  parents' ranges already allow the fix.
- **Dependabot or Renovate**: a bot with write access to PRs. Noted in D35's amendment; still its own
  decision. A bot's minimum-release-age setting would carry the same cooling-off.
- **An audit-only PR** (groups 1–3): smaller. Groups 4–5 (the in-range refresh) are two separate commits, so
  the reviewer can drop them.
- **A longer cooling-off** (14–30 days): safer, but fast-moving security fixes would wait longer. 7 days
  covered every fix here.

**Why.** An upgrade is a change to code nobody in this repo wrote. Naming each package keeps the change to
what was decided. The cooling-off keeps a just-published (possibly compromised) version out. One commit per
group with its own green suite means a regression points at one group, and holding Playwright keeps the browser
build, the image and the evidence in lockstep.

**Date.** 2026-11-19

**Amendment (Step 12b, 2026-11-19): the held items, and a version that a reviewer names inside the cooling-off.**
- **Express 5.3.0 landed** (`c38de78`), after D62's redacting error handler (`8085e5f`), as the held list required.
  Both of its new direct dependencies resolved under `--before=2026-11-12`.
- **A version the reviewer names, still inside the cooling-off, waits.** The rule is not bent for it. The reviewer
  asked for Playwright 1.65.1, published 2026-11-13 21:15 UTC.
  - `--before=2026-11-12` resolves 1.65.0, which would mean running the full browser proof twice (Chromium 158, then
    159).
  - The reviewer chose to wait. Everything else in the step proceeds, the branch is pushed as a backup, and the PR
    opens after the waiting item.
- **`--before` is a date, so "7 days" means `today − 7` at midnight.** 1.65.1 becomes resolvable on 2026-11-21
  (`--before=2026-11-14`), not at 2026-11-20 21:15 UTC. Use the date form unchanged; an hour-precise timestamp would
  just be a second rule.
- **Held now:**
  - Playwright 1.65.1, until 2026-11-21 (Step 12b item 4);
  - fast-check 4.10.3, published 2026-11-18, until 2026-11-25;
  - `@anthropic-ai/sdk` 1.x and dotenv 18 (majors). `docs/plans/step-12b.md` section 6 records what each changes
    and how discovery is affected, as the plan for their own step.

## D62: Every Express app ends with one redacting error handler: it logs an allowlisted summary and answers a generic error, so Express's default handler never sees an error

(Step 12b item 2; `docs/plans/step-12b.md`; the reviewer's Step 12b instruction, 2026-11-19.)

**Context.**
- **Three Express apps had no error handler:** the api (`createCatalogApp`), the mock bank (`mock-app/app.ts`) and
  the operator console (`createOperatorConsole`). Any error that reached Express went to its default handler.
- **Measured on Express 5.2.1** (`app.set("env", "development")`):
  - The default handler logs the error's stack.
  - body-parser's strict-mode JSON error copies the original characters into its message. So a short non-JSON
    body to the api was logged verbatim: `SyntaxError: Unexpected token 'p', "p=fake-cred-P7" is not valid JSON`.
  - A longer malformed body was not logged, because V8 quotes only the first 10 characters.
- **Express 5.3.0** (held by D61 for this reason) logs the *whole* error object. body-parser puts the raw body on
  its parse errors (`err.body`), so every malformed body is logged. Measured after item 3's bump: the 120-character
  malformed JSON that 5.2.1 did not log is logged in full by 5.3.0's default handler.
- **Not seen before:** the suite runs under `NODE_ENV=test`, where the default handler logs nothing.
- CLAUDE.md: credentials and full PII never land in logs.

**Decision.** `src/http/errorHandler.ts`, used by all three apps. Each app takes it through an optional `logError`
option (the bank uses the default), and every call site is unchanged.
- **`requestId()`** is the first middleware. It makes a fresh UUID per request and sends it back in `X-Request-Id`.
  It never reuses the client's header, which would put a client-chosen value in the log.
- **`redactingErrorHandler({ format, log })`** is the last middleware.
  - **It logs one summary**, built only from an allowlist:
    - `name`, only if it is a plain identifier;
    - `code`: `err.code` or body-parser's `err.type`, only if it matches `[A-Za-z0-9_.:-]{1,64}`;
    - `status`, `method` and `requestId`;
    - `route`: the matched route's *pattern*, router-relative inside a mounted router, or `(no route)`.
  - **It never logs** the message, the stack, `err.body`, a cause, the request body, query, headers, cookies, or
    the concrete path (it can carry an id).
  - **It answers** with the status (the error's own 4xx/5xx, else 500), `http.STATUS_CODES`' text and the request
    id: JSON for the api, a minimal HTML page for the bank and the console.
  - **After headers are sent**, it closes the socket like Express would, but without logging.
  - It never calls `next(err)`. A log sink that throws is ignored.
- **Where the summary goes:** the api and the console get the CLI's pino logger. The bank writes one JSON line to
  stderr, which Compose collects.

**Tests** (`src/http/errorHandler.test.ts`, 14):
- **The api:** a short non-JSON body and a malformed JSON body. **The bank and the console:** a too-deeply nested
  urlencoded body (a 400 parse error that carries the raw body), and a JSON body to a route that has no JSON parser,
  so the route throws.
- **Every request** carries the fake credential in the body, an `Authorization` header, a cookie and `X-Request-Id`.
- **What is checked:**
  - the credential is in no response body or header, no summary, and nothing written to stdout, stderr or
    `console.*`;
  - the summary has exactly the expected fields;
  - each app runs with `env = development`.
- **A control case** sends the same body to a bare Express app without the handler and asserts the credential
  *is* logged, so the capture can see a leak.
- **Removing the handler from the api** turns both api tests red (checked by hand while building, not a committed
  mutant).
- The same tests run again after the Express 5.3.0 bump.

**Alternatives considered.**
- **Stay on Express 5.2.1:** it already leaks (above). And it only postpones the bump that D61 held.
- **Set `env = production`** (the default handler then logs nothing): the default handler's behaviour would become
  load-bearing, and its responses still differ by `env`. It is also one forgotten setting away from a leak.
- **A pino redaction config** (`redact: ["req.body", …]`): only the api and console use pino, the bank doesn't, and
  redaction by path misses a credential copied into `err.message` (the measured leak).
- **Log a sanitized message** (strip anything after a quote): parsers' messages are not a stable format. An
  allowlist of fields can't leak what it never copies.
- **Echo a client's `X-Request-Id`** (common for tracing): it would be a client-chosen value in the log. Step 13's
  traces carry the job's `trace_id` instead.
- **One handler per app:** three copies of a security-relevant rule.
- **Keep the mock bank free of `src/` imports:** the bank already imports nothing from `src/`. But in Compose its
  logs are the fleet's logs, and one shared module is easier to keep right.

**Why.** A redaction rule is only as good as its last path. An error handler that copies nothing it was not told
to copy holds whatever Express, body-parser or V8 decide to put in an error. The tests run each app the way it
would leak and check the bytes that actually go out.

**Date.** 2026-11-19

**Amendment (Step 12b part 1 review, 2026-11-19): the route includes its mount, as a pattern.**
- **The reviewer asked** for the route to be logged as mount + route pattern (`/tenant-b/login`, not `/login`). A
  parameterized mount must log its pattern, never its values.
- **Why not log `req.baseUrl` directly:** router 2.x makes it the *concrete* matched mount (`/t/acme`), and resets
  it to `""` before the error reaches the app-level handler.
- **What is done instead:**
  - `mountRouter(parent, pattern, router)` does `parent.use(pattern, router)` and records `pattern` against the
    Layer that call created (a WeakMap).
  - The handler walks `req.app.router.stack` to the Layer whose Route is `req.route`, adding each mount's
    recorded pattern on the way: `/t/:tenant/member/:id/transfer`.
  - A mount with no path adds nothing.
  - A router mounted with plain `use(path, router)` shows as `/(unregistered mount)`. Its concrete path is never
    used.
- **The bank's prefixed tenants use `mountRouter`.** The api and the console have no mounts.
- **It reads router 2.x internals** (`layer.route`, `layer.handle.stack`, `layer.slash`) and Express 5's `app.router`.
  Four tests pin the result: a static mount, a parameterized one, a nested parameterized one and an unregistered
  one. None of them lets the tenant, the member id, the year or the memo through.
- **Alternative considered:** intercept the `req.route` assignment to capture `baseUrl` at dispatch. That value is
  still concrete for a parameterized mount, so it would not meet the rule.
- **The mutation check gains mutant 13:** the handler logs `err.message`.

**Amendment (Step 13a, first commit, 2026-11-19): reading router internals FAILS CLOSED.**
- **The reviewer accepted** `mountRouter`'s dependency on Express/router internals on one condition: if the fields are
  not where it expects them, the handler logs a fixed placeholder, never the concrete URL.
- **What changed in `routeOf`:** once a Route has matched (`req.route` is set), anything unexpected gives the fixed
  `UNKNOWN_ROUTE` = `/(unknown route)`, with nothing appended:
  - `req.route` is not an object, or its `path` is not a string;
  - `req.app.router.stack` is not an array (no `app.router`, or no `stack`);
  - the Route is under no Layer's `route` field in the walk.
- **Before this,** the last case logged `(route not in the app's stack)` + `req.route.path`. That was the router-relative
  pattern, not the concrete URL. But an upgrade that moves the fields may also change what they hold, so nothing read
  from them is trusted once the walk fails.
- **Unchanged:** no `req.route` at all is still `(no route)` (an error before routing; also what an Express that stopped
  setting `req.route` would give, which is just as fixed). A path-less mount whose `slash` field moved would show as
  `/(unregistered mount)`, also a fixed string.
- **Tests** (`errorHandler.test.ts`, 3 new, 21 in the file):
  - every route Layer's `route` field renamed in a real app (dispatch still works: router 2.x's `Route#dispatch` sets
    `req.route` itself);
  - `req.app` without `router`, as the handler sees it;
  - `summarize` with a non-string `route.path`, a non-array stack, no `stack`, and no `app`.
  - Each asserts the route is exactly `/(unknown route)`, and that no tenant, member id, year, memo or path segment is
    in the summaries, the logs or the response bodies. On the old code the first two log
    `(route not in the app's stack)/member/:id/transfer` and fail.

**Amendment to D61 (Step 13a, 2026-11-19): two findings while resolving the OpenTelemetry packages.**
- **`npm view <pkg> version --before=<date>` ignores `--before`.** It printed the `latest` dist-tag (0.301.2 for both
  exporters, published 2026-11-12 17:10, inside the cooling-off). Only `npm install … --before` applies the rule. So
  a version is chosen from the package's `time` field, installed with `--before`, and the lockfile diff records each
  path's publish time (`evidence/step-13a/deps-lockdiff.txt`).
- **A planned package can be renamed upstream.** step-13.md named `@opentelemetry/sdk-trace-base`. In the 3.x SDK it
  is `@opentelemetry/sdk-trace`; `sdk-trace-base` stops at 2.12.x and requires `@opentelemetry/api <1.10.0`. The step
  reports such a change instead of mixing SDK lines.

**Amendment to D61 (Step 12c, 2026-12-08): a named version is a floor for the rule, not a pin.**
- **The rule picks the newest version published before `today − 7`, even when the reviewer named an older one.** The
  named version is where the search starts. Three weeks after Playwright 1.65.1 and fast-check 4.10.3 were named:
  - **Playwright:** 1.65.1 is still the newest before `--before=2026-12-01`, so it was taken.
  - **fast-check:** 4.11.0 (2026-11-21, a minor) had passed the cooling-off, so it was taken instead of 4.10.3.
- **A newer release still inside the window is read and recorded, not waited for.** Playwright 1.65.2 was published
  2026-12-01 17:53 UTC, after the date-only cutoff. Its only change (#44468) is the Playwright monorepo's own lockfile
  (`cross-spawn`, in their dev tooling). The published `playwright-core` has no dependencies, and this repo's tree has
  no `cross-spawn`. Waiting a day would have bought nothing. Had its note fixed something this repo hits, the step
  would have stopped and asked (D61: "the reviewer decides").
- **The release notes are read for every version crossed,** from the GitHub releases (`gh api`). They are kept in the
  step's evidence, with each library-relevant item checked against the code (`docs/plans/step-12c.md` section 2).
  - Playwright marks behaviour changes as "Breaking changes" (1.64) or "Notable Changes ⚠️" (1.65).
  - The stop rule counts an item only if this repo's *use* of the API falls in the changed case. Here none did: no
    iframes, no `inert`, no text the browser does not render.
- **A seeded property-test library is checked for drift.** The D60 coverage counts are compared before and after,
  and the mutation check runs again. Every count and every mutant's failing-test count was identical on fast-check
  4.11.0.
- **Held now:** `@anthropic-ai/sdk` 1.x and dotenv 18 (majors; `docs/plans/step-12b.md` section 6). Other in-range
  updates `npm outdated` lists (OpenTelemetry 0.301.2 / 3.1.2, `@types/node` 26.6.11, Playwright 1.65.2) wait for a
  later dependency step.

## D63: The telemetry core: one seam, wired by hand, and every call fire-and-forget with a bounded export

(Step 13a; `docs/plans/step-13a.md`, step-13.md section 2; the reviewer's 13a instruction, 2026-11-19.)

**Context.** Day 3 adds metrics and traces to code that holds leases and writes fenced transitions. The reviewer's
rule outranks the deliverables: telemetry must never change behaviour. A collector that is down, slow or absent must
leave jobs, timings and results as they are.

**Decision.**
- **One seam.** `src/telemetry/` holds a small `Telemetry` interface (`count`, `observe`, `adjust`, `startSpan`,
  `metricsHandler`, `registerGauges`, `flush`, `shutdown`) and `NO_TELEMETRY`, the default everywhere. `otel.ts` is
  the only file that imports `@opentelemetry/*`. `createTelemetry` returns the no-op when nothing is configured.
- **Wired by hand, nothing global.**
  - A `TracerProvider` with explicit contexts and a `MeterProvider` with the Prometheus reader (`preventServerStart`).
  - No `sdk-node`, no auto-instrumentation, no global provider, context manager or diag logger.
  - The resource is built from explicit attributes: `service.name`, and the worker id as `service.instance.id`.
- **Every public method is guarded.** Its body is in try/catch. An error is swallowed, counted in
  `rote_telemetry_errors_total{kind}`, and logged as one `telemetry: degraded` warning at most every 60 s. The warning
  carries the error's class and code, never its message.
- **The span pipeline has a bound we can count:**
  - `GuardProcessor` counts spans between `onEnd` and their export's end. At 2048 it drops and counts
    `span_dropped`; the batch processor would drop silently.
  - `BatchSpanProcessor`: 500 ms delay, batch 512.
  - `SafeExporter`: a synchronous throw becomes a failed result, an exporter that never answers is given up at 2 s,
    and every failure counts `span_export`.
  - Then the OTLP/HTTP exporter, with a 2 s timeout.
- **flush and shutdown race a timer of `capMs`** and never reject. An exporter error that surfaces through
  `forceFlush` is caught there and counted as `flush`. The worker's one flush at exit is
  min(2 s, what is left of `ROTE_SHUTDOWN_GRACE_MS` since the signal) (`telemetryShutdownCapMs`), never added to it.
- **Off unless configured:**
  - `OTEL_EXPORTER_OTLP_ENDPOINT` turns on traces;
  - `ROTE_METRICS_PORT` turns on the worker's metrics and listener (`ROTE_METRICS_HOST` defaults to 127.0.0.1);
  - `--metrics` turns on the API's.
  - A bad value is a warning, and that part stays off. Building the telemetry opens no socket.
  - A metrics port that can't be bound is one warning (`startMetricsServer` resolves `null`), and the worker runs on.
- **Redaction.** Span attributes pass a per-span allowlist (`names.ts`): known keys only, and values that are
  numbers, booleans or plain identifiers. Event names must be identifiers. Label values that are not plain
  identifiers are exported as `other`.
- **13a's one span is `capability.step`.** Its parent is a synthetic remote parent. The span id is derived from
  `jobs.trace_id` (`syntheticRootSpanId`), so every worker picks the same one. That is reviewer decision 1's fallback
  for rows without `root_span_id`; 13b adds 0009 and the real root.

**Tests.**
- `telemetry.test.ts` (16): one contract for the no-op and OTel.
  - With an exporter that throws, one that hangs and one that rejects after 10 s, the calls' p99 is under 5 ms and
    the slowest under 100 ms. flush/shutdown resolve within their cap and never reject.
  - The guard drops at its bound and counts it; a hung export is released at the timeout; the warning is
    rate-limited and carries no message.
  - Configuration and the exit cap.
- `redaction.test.ts` (4): every attribute path a caller could use, params and credentials spread in.
- `metricsPort.db.test.ts` (2): a taken port gives one warning and the job completes. A free one serves Prometheus
  text with every worker metric.

**Alternatives considered.**
- **`@opentelemetry/sdk-node`:** it pulls the gRPC/proto exporters for three signals, `instrumentation`,
  `configuration`, B3 and Zipkin, and reads a wide set of `OTEL_*` variables at start.
- **Auto-instrumentation of `pg`/`http`/Express/Playwright:** patched drivers change timing and error paths exactly
  where leases and fences live (step-13.md rule 7).
- **Trusting the batch processor's own bound:** it drops without telling anyone. Counting needs our own bound.
- **Awaiting telemetry in the job path:** that is a behaviour change by definition.
- **Logging the error message in the degraded warning:** exporter errors can carry URLs and payload fragments, so
  class and code are enough to act on.

**Why.** Telemetry is the one feature whose failures must be invisible to the system it watches. Every path that
could make a call slow, throw, or keep the process alive ends inside `otel.ts`, where it is counted instead.

**Date.** 2026-11-19

**Amendment (Step 13b, 2026-12-09; step-13.md reviewer decisions 1, 3 and 4 on 13a): accepted as built, and
documented.**
- **OTLP over JSON is accepted.**
  - `@opentelemetry/exporter-trace-otlp-http` sends OTLP/HTTP with a JSON body to `<endpoint>/v1/traces`.
  - step-13.md section 3 said HTTP/protobuf, but it named this package. The proto exporter would add `protobufjs` to
    the image.
  - Jaeger v2 accepts both on 4318, so 13c needs nothing different.
- **The timing criterion is accepted:** every call's median under 1 ms, and every call under 1 s, against exporters
  that hang 5 s.
- **A hanging collector logs a rate-limited warning, not an error.** It is the same `telemetry: degraded` line, at
  most once per 60 s.
- **13b's span seam** (D68): `StartSpanOptions` gains `rootSpanId`, `parentSpanId`, `spanId` and `root`. Ids are
  forced through a one-shot `IdGenerator`. Without them a span behaves as in 13a.

## D64: Metrics: `rote_` names, counted where the state changes, and the API's DB gauges on a dedicated pool

(Step 13a; step-13.md section 5; reviewer decisions 2 and 4, 2026-11-19.)

**Decision.**
- **Names.** Every metric has the `rote_` prefix. The README maps each one to the brief's name, and `names.ts`
  holds the list (HELP text, labels, the brief's name).
- **Counted once, where the write commits** (`src/worker/telemetryEvents.ts`):
  - `jobs_completed_total{outcome}` and `job_duration_seconds` (`created_at` → now) at T4's terminal write, at a T7
    that ends the job, and at T6.2 / T6.6, which are terminal writes too.
  - `job_retries_total` at T4's requeue and T6.1.
  - `recoveries_total{result}` from the verify decision, as the brief's three: `already_done`, `resubmitted`,
    `escalated`. T6.6 counts as `escalated`.
  - `worker_crashes_total{kind}` by the worker that recovered the job: `before_intent` (from `running`), `committing`,
    `verifier`, and `reconciler` (a reconcile claim that closed a dead phase).
  - `browser_contexts_in_use` around each replay run, whether a job or a lookup.
  - `screenshot_retries_total` from replay's per-run total (D8 promised it).
- **The existing counters are forwarded.** `forwardingMetrics(InMemoryCounters, telemetry)` forwards every `inc()`,
  so call sites are unchanged and the in-memory totals still feed the log lines.
- **Closed label sets are seeded at 0**, so a series exists before its first event. `jobs_completed_total` (open set)
  appears with its first job.
- **Small additive data changes:**
  - `CLAIM_EXPIRED_SQL` also selects `created_at` (`VerifyClaim.job.created_at`, `RecoveredJob.createdAt`, both
    optional);
  - reconcile claims carry `deadReconciler`;
  - `CreatePoolOptions.statementTimeoutMillis`.
- **The API's gauges** (`apiGauges.ts`, reviewer decision 2):
  - `rote_queue_depth{tenant}` (every tenant, 0 included), `rote_breaker_state{capability}` and
    `rote_jobs_crashes_sum`.
  - They are read on every scrape from a dedicated pool (`max` 1, `statement_timeout` 1000 ms, connect timeout
    1000 ms), with a 4 s cap on the whole read.
  - Each query stands alone. One that fails keeps its gauge at the last value and counts `gauge_query`. The API's
    request pool is never touched.
  - Served at `GET /metrics` with `catalog serve --queue --metrics`.

**Tests.**
- `apiMetrics.db.test.ts` (3):
  - The gauge values, and a drained tenant reading 0.
  - **With `breakers` locked** (ACCESS EXCLUSIVE in an open transaction), a scrape takes the statement timeout and
    keeps the stale value, counted once. Meanwhile `/healthz`, `GET /jobs/:id` and an async enqueue each answer
    within their baseline + 250 ms.
  - Without the option, there is no `/metrics`.
- The equivalence test checks the counts after its scenarios: success 2, business outcome 1, resubmitted 1, deferred
  1, contexts 0.

**Alternatives considered.**
- **Counting in the state machine or the SQL:** the SQL is fenced and mirrored by the model (D39). Metrics belong
  where the worker learns that a write committed.
- **A separate exporter process for the DB gauges:** one more container on an 8 GB laptop. The reviewer chose the
  API.
- **Gauges from the API's own pool:** a slow scrape would queue behind requests, or requests behind it.
- **Gauge rows only for tenants with queued jobs:** a drained tenant would keep its last value until the series went
  stale.

**Why.** The numbers should mean what they say and cost the job path nothing: one in-memory increment after a commit
it already waited for.

**Date.** 2026-11-19

**Amendment (2026-12-09, Step 13c; step-13.md "Reviewer decisions on 13b", decision 1): `rote_recoveries_total`
gets a `kind` label.**
- **Decision.**
  - `rote_recoveries_total{result, kind}`. `kind` is a closed set:
    - `own_verify`: T5, a worker verifying its own uncertain commit;
    - `recovered`: a phase the recovery sweep claimed after a death or a deferral (T6.4, T6.5, T6.7), and the T6.6
      escalation.
  - It is derived from the phase label in one function, `recoveryKind` (`names.ts`).
  - All six `{result, kind}` series start at 0. The seeding is the cartesian product of `SEEDED_LABELS`, through
    `seedCombinations`.
- **Why.** "Recoveries" mixed a worker checking its own uncertain Submit with the fleet recovering a dead worker's.
  The dashboard's "recoveries rising during kills" has to mean the second.
- **Alternatives considered:**
  - a second counter, `rote_own_verifies_total`: two names for one decision, and a sum to get the brief's
    `recoveries_total` back;
  - the transition label itself (`T5`, `T6.4`, …) as the label: more series, and the dashboard reader would need
    the state machine to read it.
- **Tests.**
  - `telemetryEvents.test.ts`: the kind per label, and T6.6's escalation.
  - `telemetry.test.ts`: the six zero series.
  - `telemetry.db.test.ts`: the deferred scenario's count, `kind="recovered"` (it resumes at T6.7).

## D65: Replay's `observe`: an additive, synchronous, never-awaited view of a run

(Step 13a; step-13.md section 4, "one additive option, not a reuse of `onStep`".)

**Decision.**
- `ReplayOptions.observe?: (event: ReplayObservation) => void`, passed through `invokeCapability`.
- **The events:**
  - `step_start` (index, id, irreversible);
  - `step_end`, which adds the strategy that resolved the step's own target, that step's screenshot retries, and how
    it ended: `completed`, `exited`, `threw` or `superseded`;
  - `run_end`, once and last, with the run's total retries.
- **The strategy is read right after `act()`.** Recognizers and checkpoints locate too, so "the last provenance entry
  at the step's end" would be theirs. A first version did that and reported `visual` for the Submit step.
- **It is called synchronously, inside try/catch.** A returned promise's rejection gets a no-op handler, so a
  careless async observer cannot cause an unhandled rejection. It is never awaited, and nothing reads anything back.
- **Absent, no code path changes.** The worker passes it only when telemetry is on: `stepObserver` for a job's run,
  and a retries-only observer for lookups.
- **Events carry no param, value, URL or page text.**

**Tests** (`fleet.test.ts`, 3):
- a full transfer's events in order, `irreversible` only on step-11, `roleName` for Submit, and no param value in any
  event;
- a business outcome ends its last step `exited`;
- a throwing observer and a rejecting async one give the same status, outputs and evidence kinds as a run without
  one, 1 row each, and no unhandled rejection.

**Alternatives considered.**
- **Reuse `onStep`:** it is awaited and may throw on purpose (D34's fault worker). Making every worker pass one would
  put an awaited hook into every step.
- **Read telemetry off `WebSurface` after the run:** per-step timing and strategies would be lost, and a run that
  throws would report nothing.

**Why.** Extend replay, never fork it (CLAUDE.md). The option is shaped so it cannot stop or delay a run.

**Date.** 2026-11-19

**Amendment (Step 13b, 2026-12-09): `run_end` carries the run's confidence.**
- `run_end` gains an optional `confidence`. For a run that returns a result it is the same pure
  `computeRunConfidence(stepConfidenceScores)` that the evidence log's result entry records. It is absent for a run
  that threw.
- It is computed inside `observeRunEnd`, which returns at once without `observe`, so a run without an observer runs
  no new code.
- The worker puts it on `job.complete` (D69) instead of reading the evidence log back in the job path.
- Test: `fleet.test.ts`'s full transfer asserts it equals the log's number.

**Amendment (Step 14, 2026-12-12; reviewer decision 4): the worker always collects the run's confidence.**
- `runJob` always passes a minimal observer that keeps `run_end.confidence`, and forwards to `stepObserver` when
  telemetry is on. `RunJobResult` gains an optional `confidence`: part of the run's result, which the circuit breaker
  reads (D74), not telemetry.
- So "absent when telemetry is off" and "nothing reads anything back" no longer hold for `run_end`. The observer is
  still synchronous and never awaited, and the worker reads the number after `invokeCapability` has returned.
- The equivalence test (D66) still compares like with like: both halves have the observer, and it still passes.

## D66: The equivalence test, in two halves; the crash matrix's `--telemetry dead`; Compose turns telemetry on

(Step 13a; step-13.md section 7 row 3; the reviewer's 13a instruction pulled the equivalence test and the matrix flag
forward from 13b.)

**Decision.**
- **Four modes:**
  - off;
  - in-memory;
  - a **closed port** (every export refused);
  - a **black hole** (a server that accepts and never answers, so every export hangs to its timeout).
- **The in-process half** (`src/worker/telemetry.db.test.ts`):
  - Scenarios: success, business outcome, a lost lease, a deferred verify. The real `OtelTelemetry` is built per
    mode with `/metrics` served.
  - The same end state is compared: jobs, attempts, verifications and ledger rows, with timestamps, ids, tokens and
    worker names normalized away. Each scenario must run within 1.5 × off + 3 s.
  - The in-memory mode's spans are the full-transfer redaction check (section 7 row 2).
- **The worker-process half** (`src/worker/crashSubmit.db.test.ts`, the file that owns :4100): crash before and after
  Submit, the four modes **one after another**, one schema each, configured only through the environment. They were
  run at once first; four worker processes launching Chromium together overloaded the laptop
  (`evidence/step-13a/flakes.md`).
  - The child's in-memory mode is an OTLP receiver in the test that answers 200, since an in-memory exporter cannot
    cross a process boundary. It receives the clean worker's `capability.step` spans.
  - The closed mode also points `ROTE_METRICS_PORT` at a port the test holds: each worker logs exactly one warning.
  - Every mode keeps the original assertions, and the modes must match. Each drain must finish within 1.5 × off's
    + 5 s.
- **`npm run crash-matrix -- --telemetry dead`** gives every worker in the matrix `OTEL_EXPORTER_OTLP_ENDPOINT` to a
  closed port and `ROTE_METRICS_PORT=0`. Its second invocation in CI stays 13b's (step-13.md section 9).
- **Compose turns telemetry on now:**
  - workers: `ROTE_METRICS_PORT=9464` on 0.0.0.0, `OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318`;
  - the API: `--metrics`.
  - Until 13c adds Jaeger, the endpoint does not resolve. The chaos run proves that state.

**Alternatives considered.**
- **All six scenarios in child processes:** that needs :4100 for each, so they could not overlap with
  `crashSubmit.db.test.ts`, and the file would take minutes.
- **A test-only env switch for an in-memory exporter in a child:** a code path that exists only for tests.
- **The crash modes at once** (tried first): equal conditions for the four, but four Chromium-launching workers on
  top of the suite's three browser files made the first full run take 425 s, and two unrelated teardowns timed out.
  One after another costs wall time; the drain-time bound absorbs the load differences.
- **Compare wall time exactly:** chaos and Chromium timings vary by seconds. The bound catches a hang (a 2 s export
  timeout in the job path would show), not noise.

**Why.** "Never changes behaviour" is a claim about outcomes and timing, so it is tested on outcomes and timing,
with collectors that fail in the two ways real ones do: refused at once, and silent forever.

**Date.** 2026-11-19

**Amendment (Step 13b, 2026-12-09; step-13.md reviewer decisions 2 and 7 on 13a): the dead-collector matrix in its
own CI workflow; mutant 15.**
- **The crash modes running one after another is accepted.**
- **CI:**
  - There is no second invocation in the required `crash-matrix` job.
  - A new workflow, `.github/workflows/crash-matrix-telemetry-dead.yml`, has one job, **`crash-matrix-telemetry-dead`**.
    It runs the same matrix with `--telemetry dead`, then the evidence credential gate (D67) on its report.
  - It runs nightly, on `workflow_dispatch`, and on pull requests to `main` / `fleet/**` whose changes touch
    `src/telemetry/**`.
  - It is a separate workflow because `on.pull_request.paths` filters a whole workflow, and the required jobs must
    run on every PR.
  - It is not required in branch protection.
- **Mutant 15** (`15-await-flush-after-commit-intent.patch`): the worker `await`s `telemetry.flush(2000)` right after
  `commit.intent`.
  - It is caught by `src/worker/spans.db.test.ts`. Against a telemetry whose flush never resolves, the commit-intent
    hook must return within 1.5 s, and the job path must call `flush` zero times.
  - That test needs Postgres and no browser, as the `mutation-check` job has. The target is 16/16.
- **13b's spans ride the equivalence test unchanged:** the four modes now carry every section 4 span, and the
  in-memory mode checks each one against its allowlist.

## D67: The harnesses redact the workers' environment by an allowlist, and a gate fails any new evidence that holds a `.env.example` credential value

(Step 13b, before its traces; step-13.md reviewer decision 11, 2026-12-09.)

**Context.**
- `scripts/chaos.ts` and `scripts/evidence-day1-exit.ts` saved `docker inspect` of every worker as
  `worker-inspect.json`. That includes `Config.Env`, verbatim:
  - the six fake `ROTE_CRED_*` values;
  - `ROTE_DATABASE_URL`, with the dev database password.
- **37 committed folders have one:** the 36 that 12c's REPO_NOTES counted, plus 12c's own chaos folder. Found while
  checking 12c's evidence (12c open question 4).
- The values are the public fakes of `.env.example`, so nothing secret is committed. But against a real bank the same
  code would commit real credentials. CLAUDE.md: credentials never land in artifacts, logs or screenshots.

**Decision.**
- **An allowlist** (`scripts/lib/evidenceRedaction.ts`).
  - `redactContainerInspect` keeps the value of plain configuration keys only: the worker's and Compose's settings,
    and the image's `PATH`, `NODE_ENV`, `PLAYWRIGHT_VERSION` and the like.
  - Every other value is written `KEY=[redacted]`, so the file still shows which keys were set.
  - A credential-shaped key (`ROTE_CRED_*`, `*PASSWORD*`, `*SECRET*`, `*TOKEN*`, `*KEY*`, `*_URL`…) is masked even
    if someone adds it to the allowlist.
  - Both harnesses write `worker-inspect.json` through it.
- **A gate on what a run writes.**
  - The values of every `ROTE_CRED_*` line in `.env.example` (plus any the run itself used) are searched for, as
    whole tokens, in every file the run wrote. `.gz` files are read unzipped.
  - Chaos: every file in the seed folder after the data files are written. A hit is a family-judge problem, so
    `RESULT: FAIL` and exit 1. `check.txt` and `summary.json` are checked after they are written.
  - Day-1: the same, as one more `check(...)`.
  - The report names the file and the KEY, never the value.
- **A gate in CI** (`npm run check:evidence-creds`, `scripts/check-evidence-credentials.ts`):
  - **`test`** (required): every file under `evidence/` that the branch adds or modifies, diffed against its base
    (the PR's base, or the push's previous head). The checkout is `fetch-depth: 0` for that diff.
  - **`crash-matrix`** (required): every file in the report the job just wrote.
- **The committed copies are not edited.** Past evidence stays as recorded, so the CI gate reads only the diff.
- **Whole tokens, not substrings.** The values are matched only where the characters around them are not
  `[A-Za-z0-9_-]`. A substring match flagged the mutation check's output: mutant 16's failing test prints the
  test-only `fleet-op-a-x91`, which contains `.env.example`'s `fleet-op-a`.

**Tests** (`scripts/lib/evidenceRedaction.test.ts`, 6):
- every Env key of a real worker: values masked or kept as listed, nothing dropped, the input unchanged;
- an unknown key is masked, and a credential-shaped key is masked even when allowlisted;
- `.env.example`'s values are exactly the harnesses' `FAKE_CREDS`;
- whole-token matching;
- a hit found in a plain file and inside a `.gz`, with keys reported, never values;
- **the control:** the gate finds all six values in 13a's committed `worker-inspect.json`, and none once that file
  goes through `redactContainerInspect`.

By hand: the CI script on the whole `evidence/` tree flags exactly the 37 `worker-inspect.json` files and nothing
else, and it passes on 12c's committed crash-matrix report (274 files).

**Alternatives considered.**
- **Drop `Env` from the file:** simpler, but the file would stop showing how each worker was configured (lease,
  heartbeat, telemetry endpoint), which chaos reviews have used.
- **A denylist of credential-shaped keys only:** it misses `ROTE_DATABASE_URL` (the password is inside the value)
  and any future secret with an unexpected name.
- **Rewrite the 37 committed files:** the reviewer ruled it out; past evidence stays as recorded.
- **A substring gate:** it false-positives on the test-only credentials (above).
- **The CI gate as its own job:** a separate, non-required job could be red without blocking a merge. Inside `test`
  and `crash-matrix` it is part of the required checks.

**Why.** The harness is where the environment turns into a file, so the redaction goes there. The gate catches what
the redaction misses, before the evidence can be committed.

**Date.** 2026-12-09

## D68: One trace per job: the root is chosen at enqueue, and a holder span's deterministic id is emitted by whoever closed its row

(Step 13b; `docs/plans/step-13b.md` section 2; step-13.md section 4 and reviewer decision 1.)

**Context.**
- Every span of a job must land in one trace, across the API, attempts and workers.
- A killed worker never ends its open spans. Its finished ones may or may not have been exported: the batch delay is
  500 ms, and the kill comes whenever it comes.
- A span whose parent is missing is an orphan, which Jaeger shows as a broken trace.

**Decision.**
- **The root.** Migration `0009_trace_root.sql`: `jobs.root_span_id` (16 hex, CHECKed, NULL before 0009).
  - `enqueue` generates it in its one INSERT, like `trace_id`.
  - The API's `job.enqueue` span adopts it, as a root span with the row's trace id (forced ids, below). A re-send's
    span is a child of that root, `deduplicated=true`.
  - The plan said the span would write its own id into the row. Choosing the id first means nothing is read back from
    telemetry (rule 8), and the row has a root even when the API's tracing is off.
- **Holder spans have deterministic ids:**
  - `job.attempt` = SHA-256 prefix of (`attempt`, `trace_id`, the attempt's fencing token);
  - `commit.verify` / `job.reconcile` = the same over (`phase`, `trace_id`, the phase's token)
    (`src/telemetry/jobTrace.ts`).
  - Children (steps, intent, lookups, completion) hang under that id from the start, as a remote parent. The holder
    span itself is emitted at the end, with its recorded start.
- **Whoever closed the row emits it.**
  - The live holder emits it with the deterministic id only if its own fenced write closed the row: T4/T5 the attempt
    row, T7/T8 the phase row, R2 the reconcile's.
  - The recovering worker emits it only if its own transaction closed the row `crashed`, after that transaction
    committed. It uses the dead holder's id and `synthesized=true`:
    - `job.attempt.recovered` (T6.1/T6.2/T6.4/T6.6 from `running`/`committing`);
    - a `commit.verify` (T6.5/T6.6 from `verifying`);
    - a `job.reconcile` (a re-claim or R3 that closed a dead reconciler).
  - Its times are the database's: the row's `started_at` and the `lease_expires_at` that T6.0 read. Its attributes are
    the dead holder's worker, token, attempt, whether it wrote an intent, and the T6 label.
  - Fencing lets exactly one write close a row, so each deterministic id is emitted at most once. A holder that did
    not close its row (lease lost, `illegal_transition`, stopped) emits its own view under a fresh id, with the event
    `lease.lost` or `illegal_transition`.
- **The SQL changes are reads only:**
  - `CLAIM_EXPIRED_SQL` and the reconcile claim select `trace_id`, `root_span_id` and `lease_expires_at`;
  - `CLOSE_DEAD_ATTEMPT_SQL`, `CLOSE_DEAD_PHASE_SQL` and `CLOSE_DEAD_RECONCILE_SQL` return the closed row;
  - `PICK_JOB_SQL` returns `ready_at` (`queue_wait_ms`), through a new `dequeueWithInfo`.
  - No `WHERE`, `SET` or lock changed. The model (D39) and the mutation patches are untouched.
- **Forced ids** (`otel.ts`): a one-shot `IdGenerator` is set right before the synchronous `Tracer.startSpan` and
  cleared right after it. OTel draws both ids inside that call, so nothing can interleave. An invalid id is ignored.

**Known gap:** a kill inside the export window *after* a holder's own closing write loses the holder span. Nothing
synthesizes it, because the row is already closed, so its exported children show a missing parent. The crash
matrix's `after-complete` point is that kill. The job's rows and the evidence still say what happened.

**Tests:**
- `src/worker/spans.db.test.ts` (6, no browser):
  - one attempt's tree;
  - mutant 15's guard;
  - a worker dead after its intent, recovered at T6.4, plus the worst case (nothing exported);
  - a dead verifier;
  - a lease-lost zombie (a fresh id, `lease.lost`, no id twice);
  - a dead reconciler.
- `src/worker/trace.db.test.ts`: the trace test, through the API, in a real browser.
- `asyncApi.db.test.ts`: the root and a re-send's child.
- `telemetry.test.ts`: roots, parents, forced ids.

**Alternatives considered.**
- **No migration, the synthetic root only:** reviewer decision 1 chose 0009.
- **The span writes its id into the row:** that reads telemetry back into the request path (rule 8).
- **Random holder ids, children under the root:** no orphans, but no structure: a trace of 40 siblings.
- **Children under the root, with an attempt span alongside:** the steps would not show under the attempt that ran
  them.
- **Flush right after the intent,** so the dead worker's spans always arrive: that is mutant 15, a behaviour change
  in the job path.
- **The recovering worker re-emits the dead worker's children:** it cannot know which steps ran, and a duplicate id
  is worse than a missing span.

**Why.** "Who closed the row" is already decided by the fencing token in one fenced write, so tying the span to it
adds no new coordination and cannot disagree with the database.

**Date.** 2026-12-09

**Amendment (2026-12-09, Step 13c; step-13.md "Reviewer decisions on 13b", decision 2 as corrected): the gap is
kept, bounded by a test, and measured.**
- **Context.** The reviewer's first decision 2 asked for a test that no orphan exists. Orphans do exist: the known
  gap above. Asked, the reviewer corrected the decision the same day. Eager export stays, with no code change to
  export, and the test asserts the weaker property.
- **Decision.**
  - **The property:** every orphan's missing parent is the deterministic id of an attempt or a verify phase that
    the same worker closed itself. Orphans can only come from the after-complete window, never from anywhere else.
  - **The rule** (`src/telemetry/orphans.ts`, pure): an orphan is explained only when its missing parent is the
    holder id of a row that:
    - belongs to its trace;
    - is ended;
    - was held by the orphan's own `service.instance.id`;
    - was closed by its holder's own write.
    `crashed` is not a holder's close (recovery emits that holder), and neither are `lease_lost`,
    `illegal_transition` or `handed_off`. Anything else is unexplained.
  - **A second gap surfaces instead of hiding.** `MARK_LEASE_LOST_SQL` lets a worker close its own row `lease_lost`
    first. Nobody then emits the holder, and the rule calls such an orphan unexplained.
  - **Measured in every chaos run with the stack up** (D71). The run reports each orphan with its job id and its
    explanation, and an unexplained one fails the run.
  - **The README's honest limits** say all of this.
- **Tests.**
  - `orphans.test.ts`: the rule, and its negative controls.
  - `spans.db.test.ts`:
    - a worker dies at the `after-complete` fault point. The job is `succeeded`; its three exported children
      (`browser.acquire`, `commit.intent`, `job.dequeue`) are orphans; each one is explained by its own `success` row;
    - a death after the intent leaves three orphans until T6.4 recovery synthesizes the parent, then none.
- **Alternatives considered:**
  - holding a job's children until its holder is emitted, then exporting them together: no orphans, but a killed
    worker would lose its steps and intent too, and those are the spans that show what a dead worker did;
  - synthesizing the holder when the row was closed by its holder: nobody is alive to do it, because the holder's
    own process is the one that died.

## D69: The span catalogue: section 4's spans, an allowlist each, the client's key as a SHA-256 prefix, and confidence from replay

(Step 13b; `docs/plans/step-13b.md` section 3; reviewer decision 3.)

**Decision.**
- **Section 4's spans, each with its allowlist in `names.ts`:**
  - `job.enqueue`, `job.dequeue`, `job.attempt`, `browser.acquire`, `capability.step`;
  - `commit.intent`, `commit.verify`, `verify.lookup`;
  - `job.recover`, `job.attempt.recovered`;
  - `job.reconcile`, `reconcile.lookup`;
  - `job.complete`.

  The events are `lease.lost`, `illegal_transition` and `screenshot.retry`.
- **`commit.intent`** carries:
  - `idempotency_key` = `sha256:` + the first 16 hex of SHA-256(the client's Idempotency-Key), never the key;
  - `memo_key` raw (reviewer decision 3);
  - the token, and `result` (`written` / `fenced` / `unknown`).
- **No span carries** a param, an amount, a member id, a credential, the raw key, a URL, page text or an error
  message. The memo appears only as `commit.intent.memo_key`. 13a's value rule still applies on top: numbers,
  booleans and identifiers only.
- **`commit.verify.result`** is what the history said, mapped from the D43 decision: `already_done`; `not_found`
  ([0, 0]: resubmitted, exhausted, not committed final); `ambiguous` (escalated); `unavailable` (deferred). The exact
  `decision` and `outcome` are attributes too. A phase that did not decide says `lease_lost`, `stopped`,
  `illegal_transition` or (synthesized) `crashed`.
- **`job.complete.confidence` comes from replay** (D65 amendment): `run_end` carries the run's confidence, the same
  pure `computeRunConfidence` the evidence log's result entry records, computed only when `observe` is set.
  Reading it back from the log would be an awaited file read in the job path.
- **`browser.acquire`** times the worker's `getBrowser()` (its one browser, relaunched if dead, D13). The context
  itself opens inside replay.
- **`queue_wait_ms`** = lease − `COALESCE(not_before, updated_at)`: from the job's due time after a backoff, else
  from its enqueue or requeue.
- **The API** (`catalog serve --queue`) builds its telemetry from the environment for traces (`--metrics` still gates
  metrics). It flushes once, capped at 2 s, after the server closes on SIGTERM. Compose gives it
  `OTEL_EXPORTER_OTLP_ENDPOINT`, unresolvable until 13c.

**Tests.**
- `redaction.test.ts` (+4):
  - every section 4 span has an allowlist and nothing else has one;
  - no allowlist names a forbidden key;
  - every span, offered params, credentials, memo, raw key, URL and error, exports none of them;
  - `commit.intent`'s digest.
- `spans.db.test.ts` and the trace test apply the same check to every span they produce.
- The equivalence test (13a) checks the new spans against their allowlists in its in-memory mode.
- `fleet.test.ts`: `run_end`'s confidence equals the evidence log's.

**Alternatives considered.**
- **The raw key** (the brief's wording): reviewer decision 3 chose the prefix.
- **A 64-hex full digest:** longer than the attribute rule's 64 characters with the prefix, and 64 bits already
  identify a key within a tenant.
- **`readRunConfidence` after the run, not awaited:** a file read racing the next job, for one attribute.
- **`confidence` on a separate span:** `job.complete` is where the brief's dashboard looks.

**Why.** The allowlist is the only thing that can't leak what it was never told to copy. Every new attribute is a
decision recorded in one file, checked by a test that offers every span everything a careless caller could give it.

**Date.** 2026-12-09

**Amendment (Step 14, 2026-12-12): the breaker's marks are on `job.attempt` and `job.dequeue`.**
- `job.dequeue` gets `breaker_probe` and the event `breaker.probe` when its lease claimed a breaker's probe (D75).
- `job.attempt` gets `breaker_transition` (for example `closed-open:consecutive_failures`) and the event
  `breaker.opened` or `breaker.closed` when its T4 or T5 moved the breaker (D76).
- **Not on `job.complete`, as the plan said:** a requeue after a failure and T5 emit no `job.complete`, and those are
  exactly the writes that open a breaker. `job.attempt` is emitted by every write that closed the attempt row.
- The transition is written `from-to:reason`, not `from->to`, because span attribute strings allow only
  `[A-Za-z0-9_.:-]`.
- Test: `spans.db.test.ts` opens a breaker with one failure, then claims and closes its probe, and checks the three
  marks against the allowlists.

## D70: Jaeger, Prometheus and Grafana in Compose: pinned by version and digest, provisioned from files, anonymous read-only Grafana, no profile

(Step 13c; `docs/plans/step-13c.md` section 3; FLEET_BRIEF's observability stack; step-13.md section 6.)

**Decision.**
- **Three services, none a dependency of any fleet service.** Startup never waits on telemetry (rule 5). Each is
  `restart: "no"`, and each publishes its UI on 127.0.0.1 only:
  - `jaeger` (16686);
  - `prometheus` (9090);
  - `grafana` (3000).
- **Images pinned by version AND digest** (`name:version@sha256:<index digest>`). D61's cooling-off is applied to
  image tags: the tag was last pushed on or before the step's date minus 7 days.
  - `jaegertracing/jaeger:2.23.0` (2026-11-05);
  - `prom/prometheus:v3.16.0` (2026-11-05);
  - `grafana/grafana:13.3.2` (2026-11-24).
  - Held: Grafana 13.3.3 and 13.4.0 (2026-12-08; resolvable from 2026-12-16), and Prometheus v3.17's release
    candidates.
  - Grafana's major moved past step-13.md's "12.x". 13 is taken because file provisioning is unchanged, and 12.4 is
    the older line.
- **Jaeger v2** with `observability/jaeger/config.yaml`, trimmed from the image's own all-in-one config:
  - OTLP/HTTP in on 4318, on the Compose network only (the API's and the workers' endpoint since 13a);
  - the in-memory store (10 000 traces);
  - the query UI and API.

  No gRPC, Thrift, Zipkin, sampling, MCP, expvar or zpages listeners, and its own metrics off. 2.23 no longer serves
  `/api/services`, but `/api/traces/<id>`, the one the harnesses read, is there.
- **Prometheus** scrapes every 5 s:
  - every worker replica, by Compose DNS (`dns_sd_configs` on `worker`, port 9464, refreshed every 5 s);
  - the API's `/metrics` (its DB gauges, D64).
  `rote_workers_alive` is a recording rule, `sum(up{job="worker"}) or vector(0)`: a dead worker cannot report itself.
  Retention is 2 days / 200 MB.
- **Grafana is provisioned from committed files, with no clicks:**
  - the datasource (`uid: rote-prometheus`, not editable);
  - the dashboard provider (`allowUiUpdates: false`);
  - `observability/grafana/dashboards/fleet.json` ("rote fleet", `uid: rote-fleet`).

  The panels:
  - the brief's: jobs per minute, p95/p50 latency, queue depth per bank, workers alive;
  - the reviewer's: recoveries by result and kind, crash budget in use, duplicates, illegal transitions, reconciles
    abandoned, telemetry drops;
  - breaker state, retries, browser contexts.

  Every counter panel goes through `rate`/`increase`, which handle a killed worker's reset.
- **Grafana access: anonymous `Viewer`, LOCAL DEMO ONLY.** The login form and basic auth are off, and no admin user
  is created. Nobody can log in, so there is no credential to know or leak. Plugin preinstall, update checks,
  analytics and the news feed are off. The README says local demo only, and the port is loopback.
- **Memory limits**, from the idle measurement when the stack first came up:

  | Service | Idle | Limit |
  | --- | --- | --- |
  | Jaeger | 15 MiB | 200m |
  | Prometheus | 95 MiB | 256m |
  | Grafana 13 | 262 MiB | 512m (300m left no headroom) |

  4 workers × 700m + 968m = 3 768 MiB, under the Docker VM's 3 920 MiB. The config test checks the sum.
- **No Compose profile.** The plan's criterion was no OOM and a whole-stack peak under 3.2 GiB with the full stack
  and 4 workers in a chaos run. Measured (D71's sampler, every 5 s):
  - a whole-stack peak of 1 504 MiB in the canonical run, 1 435 MiB in the telemetry-stopped run, and at most
    1 543 MiB across the step's six 100-job runs;
  - no OOM on any of the 10 containers;
  - Grafana peaked at 406 MiB with the dashboard open, so the first 300m limit would have been OOM-killed. So `docker compose up` brings everything. The harnesses still pass
  `--profile observability`, which is harmless without a profile.

**Tests.** `scripts/lib/observabilityConfig.test.ts` (12) reads the committed config as text, with no YAML parser
added:
- the pins and the limits, and their sum;
- loopback ports, and OTLP not published;
- no `depends_on` on the stack;
- Grafana's anonymous settings;
- Prometheus's job and port against the workers' and the API's;
- the recording rule's name against `names.ts`;
- every query's metric names against `names.ts`;
- every required panel;
- counters only through `rate`/`increase`;
- no `.env.example` credential under `observability/`.

**Alternatives considered.**
- **The OpenTelemetry Collector in front of Jaeger:** one more container on the 8 GB laptop, for no routing the fleet
  needs.
- **Grafana with an admin password from `.env`:** a credential to keep out of evidence and screenshots, for a local
  read-only demo.
- **A profile from the start:** the brief asks for the stack with the fleet, and the measurement says it fits.
- **Tags only:** a re-pushed tag would change the image under the same name; the digest cannot.
- **Prometheus's `docker_sd_configs`:** it needs the Docker socket mounted into a container.

**Why.** The dashboard has to come up the same on every machine with no hands on it. Because the stack has no part
in startup, losing it can only cost the pictures.

**Date.** 2026-12-09

## D71: Every chaos run with the stack up measures its orphan spans; an unexplained one fails the run

(Step 13c; `docs/plans/step-13c.md` section 4; step-13.md "Reviewer decisions on 13b", decision 2 as corrected;
D68's amendment.)

**Decision.**
- **`chaos --observability`** brings the stack up with the fleet and stops it with the fleet. Jaeger's UI must answer
  before the first enqueue, so the API's root spans are not lost.
- **After the drain plus 3 s** (the exporters' 500 ms batches), every job's trace is read from Jaeger's query API
  (`scripts/lib/jaeger.ts`). A trace that is missing or has orphans is read once more 5 s later, so a late batch is
  never counted as lost.
- **Each orphan must be explained twice:**
  - **by the rule** of `src/telemetry/orphans.ts` (D68's amendment): the same worker held the row and closed it
    itself;
  - **by the timing:** a `kill` of that worker's replica whose `[issuedAt, returnedAt]` overlaps
    `[ended_at, ended_at + 3 s]`. `ended_at` is moved to the host clock by the database clock offset, measured at the
    start from 5 `clock_timestamp()` samples. The best sample's half round trip is the tolerance.
- **The run fails on** an unexplained orphan, a job with no trace, or a fake credential value in any trace read
  back.
- **`orphans.json` and `check.txt`** list each orphan: its job, span, parent, worker, and the explanation with the
  kill. `orphan-traces.json` keeps the traces that had orphans.
- **"Not measured"** is said, and never passed silently, when Jaeger was stopped mid-run (its memory store is gone)
  or when the run had no `--observability`.
- **`--stop-telemetry-at <d>`** stops `jaeger` and `prometheus` mid-run. The oracle and the family judge must still
  pass. At least one `telemetry: degraded` line after the stop must show that the collector really went away.
- **Every run** (additive) also:
  - sums `docker stats` over all `rote-*` containers per sample (`memory-totals.jsonl`, the peak);
  - checks `OOMKilled` on every container, not only the workers;
  - adds `issuedAt`/`returnedAt` to kill events.

  `summary.json` gains an optional `observability` object, which `chaos-seeds` ignores.

**Measured** (`evidence/step-13c/`):
- the canonical run, seed 2079684057: 100/100 traces, 1 846 spans, 0 orphans;
- the clipped-trace attempt of the same seed: 30 orphan spans on 2 jobs, all explained. Each was a worker killed
  (its kill issued) 0.16 s and 0.06 s after its own `success` write, before its `job.attempt` was exported.

**Tests.**
- `scripts/lib/jaeger.test.ts` (15): Jaeger's JSON read back, the clock offset, the kill window, the measurement's
  explained and unexplained cases, and the log-line counter.
- Two smoke runs before the commit: 20 jobs with the stack up, 0 orphans; and telemetry stopped at 15 s, 4 degraded
  lines, the oracle 20/20 ok.

**Alternatives considered.**
- **Counting orphans without explaining them:** a number that would hide the second gap (`lease_lost`).
- **The rule without the timing:** a holder span lost for any other reason (a queue drop, a bug) would pass if its
  row looked right.
- **Jaeger's Badger store, to measure across a stop:** more memory and a volume, to measure a run whose point is that
  the collector is gone.

**Why.** The reviewer's rule is that an orphan can only come from the after-complete window. A rule like that is
only worth something if every run checks it, against the kills that actually happened.

**Date.** 2026-12-09

**Amendment (Step 14, 2026-12-12; Step 13c reviewer decision 5): an orphan under a `lease_lost` attempt stays a
failure, by design.** A worker whose lease was lost while it ran emits its `job.attempt` under a fresh id (D68), so
the children it exported under the deterministic id have no parent. Nothing in the after-complete rule explains them,
and the run fails. That is intended: a lost lease is the zombie path, and it must be loud. Documented in
`FLEET_DESIGN.md`, "What is guaranteed, and what is not".

**Amendment (Step 17b, 2026-12-14): generalized by D92.** The kill that explains an orphan is now the kill of the
worker responsible for emitting its missing parent, after the write that should have produced it: the holder at its
own closing write (this rule, unchanged), or the recovering worker at the recovery write that closed the row
`crashed`. The lease_lost amendment above stands.

## D72: The two proof screenshots are made by a script, from the run's own data, and gated for credentials

(Step 13c; `docs/plans/step-13c.md` section 5.)

**Decision.**
- **`npm run observability-proof`** brings the stack up, runs the canonical chaos run as a child
  (`--observability --keep-up`), and stops everything at the end.
- **The dashboard is captured during the run.**
  - Prometheus is polled every 5 s until the fleet has been at 4 workers and then
    `min_over_time(rote_workers_alive)` < 4 (a kill showed), and `sum(increase(rote_recoveries_total))` ≥ 1.
  - Grafana is then opened in kiosk mode over the run's window. The script waits until all 13 panels have loaded,
    with no loading bar, and settles 5 s for the canvases.
  - The answers it acted on, and the series behind the panels, are saved as `dashboard-queries.json`.
  - A run that ends first fails the script.
- **The trace's job is picked by rules, not by hand** (`scripts/lib/proofPick.ts`). From the rows:
  - exactly one attempt, `crashed` with a commit intent, by worker A;
  - a chaos kill of A's replica that held it;
  - one T6.4 phase by worker B ≠ A that decided `already_done`, and no other phase;
  - the job `succeeded`/`already_done`;
  - 1 ledger row.

  From its trace:
  - the root;
  - `job.attempt.recovered` under attempt 1's id, for A, with `commit_intent` and `synthesized`;
  - `job.recover` (T6.4);
  - B's `commit.verify` (`already_done`) with a `verify.lookup` and `job.complete` under it;
  - no orphan.

  The rank: the Submit (A's irreversible `capability.step`) shown first, then more of A's spans, then the job id.
  `pick.json` lists each near job and why it was or was not picked. No qualifying job is a non-zero exit, and the
  run is repeated.
- **The trace page** opens the recovered attempt and the verify, so their attributes show. It is clipped below the
  lowest row, measured from the trace's own span names. It fails if `verify.lookup` or `job.complete` is not on the
  page.
- **The credential gate** covers:
  - each page's text before its screenshot is saved;
  - each PNG's text chunks (`scripts/lib/pngText.ts`; Playwright writes none, checked);
  - the alt texts in `screenshots.json` (the README uses the same text);
  - every file written.

**Attempts** (all kept under `evidence/step-13c/`):
1. Seed 412432443: chaos PASSED, but no job qualified. Its one near job had a dead verifier and was resubmitted.
2. Seed 2079684057: PASSED, but the trace image was cut off below the verify's detail. The clip was taken at the last
   "rote-worker" text in DOM order. Fixed in `78c831a`, and checked against that run's saved trace.
3. Seed 2079684057: PASSED, but its dashboard showed the previous attempt's tail. Prometheus has no volume, but
   `docker compose stop` keeps the container, so its TSDB survived. For the 5-minute lookback, "Workers alive" read 4
   before this run's workers existed, and an earlier run's recovery spike sat in the first minute. The proof now
   recreates the three containers (`c4e0bbe`). Its dashboard image is kept as a failing one.
4. Seed 2079684057: PASSED, and still stale. The Prometheus image declares `VOLUME /prometheus`, and Compose carries a
   container's anonymous volumes over to its replacement, even with `--force-recreate`. The proof now runs
   `docker compose rm --stop --force --volumes` on the three before bringing them up. Before the chaos run starts, it
   checks that Prometheus holds no `rote_` series and saw no worker in the last hour (`81b7437`). Its dashboard image
   is kept as the second failing one.
5. Seed 2079684057: **the canonical run.** Prometheus was checked empty at the start. Chaos PASSED: 100/100 ok, 13
   kills, 0 orphans. Two jobs qualified, tied on the ranking (neither had its Submit span exported; 11 of A's spans
   each), and the job id decided. The run is stamped `81b7437+dirty`: the uncommitted changes were the docs
   (DECISIONS.md, REPO_NOTES.md) and no code.

Neither qualifying job of the canonical run had A's Submit span: the kill took the export batch holding it. The
ranking prefers one that has it, but a picture needs none of it to be true: the intent is in the database, and
"done" is in the bank.

**Alternatives considered.**
- **Screenshots taken by hand:** not reproducible, and nothing would say why that job was chosen.
- **The dashboard after the run:** a quiet fleet. The brief wants kills visible while they happen.
- **A Grafana image renderer:** another large container.

**Why.** A screenshot is only proof if anyone can regenerate it and get the same kind of picture for the same
reasons, and if a script, not someone's eye, says what the picture contains.

**Date.** 2026-12-09

## D73: A short README by result, three topic docs by subject, a link check in CI, and proof by risk

(The README step before Day 4; docs only, plus the link checker.)

**Decision.**
- **The README** (about 170 lines) says what the system does and what it has proven, in this order: what it is, the
  results (each number linked to its evidence), the problem, how it works (two Mermaid diagrams), the two proof
  screenshots, a quickstart, honest limits, a repository map, further reading. It never says when something was
  built: no "Day N", "Step N" or D-numbers. The badge points at `main`.
- **Everything else moved, rewritten under the same rule,** into `docs/FLEET_DESIGN.md` (the design, its guarantees
  and the why of each choice), `docs/OPERATING.md` (setup, tests, CI, the harnesses, the operating commands,
  observability, memory, Windows notes) and `docs/CAPABILITIES.md` (discovery, the artifact, replay, the catalog,
  approval, tenants). `docs/plans/` and this file keep their history.
- **`npm run check:links`** (`scripts/check-links.ts`, the parser in `scripts/lib/links.ts` with its tests, no new
  dependency) fails if a relative link or image in `README.md` or `docs/*.md` points at a missing file. It skips
  fenced code and code spans, other sites, and same-file anchors; `docs/plans/` is not checked. It runs in CI's
  `test` job, whose name is unchanged.
- **Proof by risk** (CLAUDE.md): docs only, the link check; code outside the fleet core, `test:fast` per commit and
  the full suite once before pushing; the fleet core, the full proof as before. Never push on red.

**Alternatives considered.**
- **Keep the build-diary README and add a summary on top:** the result stays buried under 600 lines.
- **Delete the old sections:** they hold the operating detail and the reasoning a reviewer asks about.
- **A link-check action or an npm package:** a new dependency and a supply-chain pin for about 80 lines of code.
- **Check anchors too:** GitHub's heading-slug rules would need reimplementing; the broken-file case is the common
  one after a move.
- **The full suite before every commit, whatever changed:** minutes of laptop time for a docs commit, with CI
  running the same suite anyway.

**Why.** A reviewer reads the README first and decides in a minute. It must state the result, link every number to
its evidence, and say plainly what is not guaranteed. The depth stays one click away.

**Date.** 2026-12-09

## D74: A circuit breaker per (capability, tenant), its state in Postgres, decided by one pure machine

(Step 14; docs/plans/step-14.md sections 3–4; reviewer decisions 2, 3 and 5.)

**Decision.**
- **One breaker per (capability, tenant)** (reviewer decision 2): a broken page on one bank stops that bank's jobs of
  that capability, never another bank's. `breakers` is keyed `(capability_id, tenant_id)`; `breaker_events` logs every
  state change with its reason, the job that caused it, the worker, the failure count and the rolling confidence
  (migration `0010_breaker.sql`).
- **States and reasons.** closed → open on K consecutive failures (`consecutive_failures`) or on a rolling confidence
  below θ over at least `minSamples` runs (`low_confidence`); open → half_open when a dequeue claims a job after the
  cooldown (`cooldown_elapsed`; D75); half_open → closed on the probe's success at θ or above (`probe_succeeded`, the
  failure count and the window cleared); half_open → open on its failure (`probe_failed`), its success below θ
  (`probe_low_confidence`) or its loss (`probe_lost`; D76); any → closed by an operator (`operator`, with a reason).
  Stragglers (jobs leased before the trip) never move an open or half-open breaker.
- **Signals** (`breakerSignalFor`, pure; reviewer decision 3): `succeeded` and `business_outcome` are a success, with
  the run's confidence; a replay failure, a throw before anything irreversible, and an error after Submit (the run
  goes to verify, recorded by T5) are a failure. `needs_human`, `invalid_job` and an aborted run are none. A crash,
  `lease_lost` or `illegal_transition` records nothing.
- **The confidence trigger reuses rote's own score**: each sample is the run's `computeRunConfidence`, the rolling
  value is the same mean over the last W, and θ is `DEFAULT_CONFIDENCE_THRESHOLD`, imported. A capability is promoted
  by three runs at 0.8 or above, and its breaker opens when its recent runs average below 0.8: one bar, both ways.
  Only success and business-outcome runs add samples.
- **Settings** (reviewer decision 5): K = 5, a 60 s cooldown, W = 10, `minSamples` 5, θ = 0.8, each from
  `ROTE_BREAKER_*` with these defaults. A bad value stops a worker at start. `ROTE_BREAKER=off` (the demo's
  counterfactual only) records no signals.
- **The machine is pure** (`src/fleet/breaker.ts`, like D39): the SQL locks, reads and writes; every decision is
  `onSignal`, `onProbeClaim`, `onProbeLost` or `onOperatorClose`. A property test (`breaker.property.test.ts`) checks
  the invariants over random sequences, and a model-vs-real test (`breakerModelVsReal.db.test.ts`) runs the same
  commands against Postgres and compares every row, every event and the dequeue predicate per job.
- **The operator command:** `rote breaker status [--json]` (exit 1 when any breaker is not closed) and
  `rote breaker close <capability> --tenant <id> --reason <text>`. The reason is stored in `breaker_events.note`,
  required for `operator` and refused otherwise.

**Also decided while building.**
- **`0010_breaker.sql` was amended once before it was ever applied** (the `note` column and its CHECK, for the
  operator's reason). It had reached no database but the test schemas and no pushed commit; once applied, migrations
  stay forward-only.
- **The API reads the `ROTE_BREAKER_*` settings for its gauges and only warns on a bad value**, falling back to the
  defaults: telemetry never stops the API (D63). A worker refuses to start on the same value.
- **The demo's `drift` mode changes only the transfer pages** (`/control/ui-break`), so the same tenant's
  `member-lookup` keeps confidence 1 and stays a control in the demo's judge.
- **The model-vs-real test resets with `DELETE`, not `TRUNCATE`,** between its 200 runs. With `TRUNCATE` its time swung
  between 15 s and 145 s on the laptop; with `DELETE` it held at about 15 s. The cause (suspected: `TRUNCATE`'s file
  operations on Docker's disk) is not proven.

**Alternatives considered.**
- **Computing the state from `job_attempts` on the fly:** every dequeue would aggregate history; no row to lock, so
  two dequeuers could both claim the probe.
- **An EWMA instead of a window:** one number, but not the score auto-promotion uses, so the two bars would drift.
- **A per-worker, in-memory breaker:** each worker would learn the outage separately (K failures each), and a
  restarted worker would forget it.
- **One breaker per capability:** one bank's broken page would stop every bank's jobs of that capability.
- **`business_outcome` as a failure:** "no such member" is the capability working; counting it would trip the breaker
  on data, the distinction the project rests on.

**Why.** The breaker exists to stop burning attempts against a page that is broken for everyone, while every other
(capability, bank) keeps running. The decision must be shared by every worker, survive restarts and be checkable by a
script afterwards, so it lives in the database with a log, and the logic stays in one pure function the tests can
drive exhaustively.

**Date.** 2026-12-12

## D75: The dequeue predicate and the probe claim: held jobs stay queued, nothing else waits (amends D18)

(Step 14; docs/plans/step-14.md section 5.)

**Decision.**
- **One predicate,** `DISPATCHABLE_SQL` (`src/queue/breaker.ts`): a job is held while its breaker is open and cooling
  (`open_until > now()`), or half-open with another job as its probe. It is inserted where the `not_before` test
  already is: the tenant claim's `EXISTS` and `ORDER BY`, and the pick. The pure `dispatchable` mirrors it, and the
  model-vs-real test compares the two on every job.
- **The probe claim.** When the job picked belongs to an open, cooled breaker, `CLAIM_PROBE_SQL` flips it to half-open
  with that job as its probe, in the dequeue's transaction, before the lease. Two dequeuers cannot race for it: both
  need the tenant's row lock first. 0 rows (an operator close landed between the pick and the claim) rolls the try
  back and excludes the tenant, the existing retry.
- **Lock order:** dequeue takes the tenant row, the job row, then the breaker row; T4 and T5 the job row, the attempt
  row, then the breaker row; the sweep and the operator command the breaker row only. Every path takes the breaker
  row last and at most one of them, so there is no cycle.
- **All times are the database's** (D22): no statement takes a timestamp parameter, which a test checks.
- **D18's guarantee becomes:** dequeue returns null only when no unexcluded, unlocked tenant has a *dispatchable* due
  job within its cap.

**Why nothing starves.** Held jobs stay `queued`, so they take no tenant slot. The pick skips them, so the same
tenant's younger jobs of another capability are leased in order. The claim skips a tenant whose only due work is
held, so no dequeue is spent on it. When the breaker closes, the backlog drains at the tenant cap's pace.

**Mutant 17** (`scripts/mutations/17-half-open-admits-any-job.patch`): the half-open clause becomes `false`, so a
half-open breaker admits every job. `dequeue.db.test.ts` and the model-vs-real test catch it.

**Alternatives considered.**
- **An advisory lock per breaker:** the tenant row lock already serializes the claim; a second lock adds an ordering
  to get wrong.
- **A timer that flips open to half-open:** a process to supervise, and a probe slot that could open with no job to
  run.
- **Failing the held jobs:** the point is that they wait; failing them is what the breaker prevents.

**Why.** A held job must cost nothing: no slot, no attempt, no wasted dequeue. Putting the test exactly where
`not_before` already sits reuses an argument that is already proven (D18, D49).

**Date.** 2026-12-12

## D76: T4 and T5 record the signal in their own transaction; a lost probe reopens the breaker

(Step 14; docs/plans/step-14.md section 6; reviewer decisions 3 and 6.)

**Decision.**
- **T4** (`completeJob`) **and T5** (`completeIntoVerify`) take one optional, additive input, `breaker: { signal,
  config }`. Without it nothing changes. With it, inside the existing transaction and only when the fenced `UPDATE
  jobs` matched (a fenced-out completion never counts), they ensure, lock, decide and write the job's own breaker,
  and log the transition. `completeJobWithRetry` retries the whole transaction, so a signal is recorded exactly once
  per recorded completion.
- **A lost probe** (reviewer decision 6): a half-open breaker whose probe job is no longer live (verified by recovery,
  failed at the crash cap, escalated, or ended by a T4 with no signal) is reopened by the recovery sweep
  (`sweepLostProbes`, one statement, `FOR UPDATE SKIP LOCKED`) with a fresh cooldown: an unproven probe proves
  nothing. A probe that only crashed before its intent (T6.1) stays the probe, and its job is the only one let
  through.
- **A probe can never loop forever** (the reviewer's addition, 2026-12-13: D59's abandon rule applies to probes). Checked,
  and already true, by three bounds:
  - A probe job's own deaths count against its crash budget like any job's (D58). At the cap it ends `failed` (T6.2)
    or `needs_human` (T6.6), is no longer live, and the sweep reopens the breaker (`probe_lost`). Test:
    `breaker.db.test.ts`, "at the crash cap (T6.2 failed) it is lost".
  - Reconcile claims only terminal jobs (`RECONCILABLE_STATES`: succeeded, failed, business_outcome), and the sweep
    already treats those as not live. So a probe has let go of its breaker before any reconcile of it starts. Its
    reconcilers' deaths are capped and abandoned by D59 exactly as for any job: the breaker never gates or reads
    reconcile (nor verify).
  - Each `probe_lost` needs its probe job to have ended, and each new probe is claimed only after a fresh cooldown.
    So a breaker cannot cycle without consuming jobs, and it holds at most one probe at a time.
- **Why the sweep never releases a live probe:** a job turns terminal only by a committed write, and when that write
  is the probe's own T4 with a signal, the same transaction has already moved the breaker off half-open. A row T4 is
  writing is skipped until the next sweep.
- **Tested with real processes:** `breakerProbe.db.test.ts` (the `slow` project) kills the probe's worker right after
  Submit; recovery verifies the job, the sweep records `probe_lost`, and the next probe closes the breaker; the oracle
  finds exactly 1 ledger row.
- **The worker always collects the run's confidence** (reviewer decision 4; amends D65): `RunJobResult.confidence`,
  part of the run's result, telemetry or not.

**Alternatives considered.**
- **A separate transaction after T4:** a crash between the two would lose the signal, and a retried T4 could count
  it twice.
- **Treating a lost probe as a success, or leaving the breaker half-open:** the first closes it on no evidence; the
  second holds the capability forever, since no other job may pass.

**Why.** The signal and the outcome it describes must commit together, or the breaker's count and the jobs disagree
after a crash. The lost-probe rule keeps the breaker live through every way a probe can end.

**Date.** 2026-12-12

## D77: Tenant-c's confidence fixed by ranking what resolves there first, re-approved; the breaker keyed per tenant

(Step 14; docs/plans/step-14.md section 1 and reviewer decisions 1–2.)

**Decision.**
- **The finding:** tenant-c (the hostile-markup tenant) resolved every targeted step by its last strategy, so each
  successful tenant-c run scored confidence 0 (`transfer` 0, `member-lookup` 0, `transfer-history-lookup` 0.1), and
  tenant-b's `member-lookup` scored 0.667. With chaos enqueuing the three tenants in turn, `transfer`'s rolling mean
  sat near 0.67, so "below 0.8 opens the breaker" would have opened it in every run with nothing broken.
- **The fix** (reviewer decision 1, option A): each affected (capability, tenant) gets an override that moves the
  strategy that actually resolves there to the front and keeps the others after it. The same element is acted on, so
  the run's behaviour is unchanged and only its score moves. Each was re-approved through the normal path (D30's
  override digest), with evidence before and after (`evidence/step-14/tenant-confidence/`): every run now scores 1.
  It landed before any worker recorded a breaker signal.
- **Keyed per (capability, tenant)** (reviewer decision 2; D74).

**Alternatives considered.**
- **Exempting tenant-c from the confidence trigger:** the bank whose markup is most fragile would be the one the
  breaker never watches.
- **A lower θ for the breaker:** two bars for one score, and a real drift on tenants a and b would go unnoticed
  longer.
- **Only the count trigger:** a page that still works by its last-resort strategy, the earliest warning, would never
  open anything.

**Why.** The score measured the override ranking, not the bank. Fixing the ranking makes 1 mean "the page is as
approved" on every tenant, which is what the breaker needs to read.

**Date.** 2026-12-12

## D78: The test files that start the mock bank on :4100 run in their own vitest project, one at a time, last (amends D31, D48)

(Step 14; the reviewer's decision on PR #9's red `test` check, 2026-12-13, option A.)

**Context.** `listenBank()` (`src/testing/workerProcess.ts`) starts the mock bank on the fixed port 4100, because the
committed transfer artifacts and tenant overrides point there. Its header already said "never run two of these at
once". Step 14 added a second file that calls it, `breakerProbe.db.test.ts`, next to `crashSubmit.db.test.ts`, and
both sat in the `slow` project, which shares a pool of 3 files with `browser`.
- On the laptop the longest-first queue happened to keep the two apart in four full runs.
- On CI they overlapped. `breakerProbe.db.test.ts` failed in setup with "port 4100 is in use" (PR #9's first run:
  973 passed, the one file failed).

It was a race the change introduced, not a flake.

**Decision.**
- **A fourth project, `bank-port`** (`BANK_PORT_TEST_FILES` in `vitest.browser-files.ts`): exactly the test files
  that start the bank on :4100, today `crashSubmit.db.test.ts` and `breakerProbe.db.test.ts`.
  - It has `maxWorkers: 1` and `sequence.groupOrder: 2`. vitest gives each group its own pool and runs the groups in
    order, so these files run one at a time, after `unit-db` (group 0) and after `browser` and `slow` (group 1).
  - `unit-db` excludes them, so `npm run test:fast` leaves them out, as it did when they were `slow`.
- **The guard** (`src/testing/browserProject.test.ts`):
  - It scans every test file, with comments stripped, for `listenBank(` or a `.listen(` on `BANK_PORT` or `4100`,
    and requires the result to equal `BANK_PORT_TEST_FILES` exactly. It skips itself, because its detector fixtures
    name `listenBank()` as strings.
  - It checks that the real `vitest.config.ts` gives `bank-port` those files, `maxWorkers` 1, and a `groupOrder`
    above every other project's.
  - The three file lists must be disjoint. Every Chromium-launching file must be in one of them, as before.
  - Checked by hand: with `crashSubmit.db.test.ts` moved back into `SLOW_TEST_FILES`, the guard fails.
- No fleet code changed. `scripts/test-timeline.ts` knows the new project name.

**Alternatives considered.**
- **A Postgres advisory lock around `listenBank`:** no file moves, but the waiting file holds one of the 3 browser
  slots idle for up to about 150 s (`crashSubmit` takes 144 s on CI), and the lock is invisible in the config.
- **Folding the probe test into `crashSubmit.db.test.ts`:** fixes today's pair, but the next file that needs the
  bank on :4100 brings the race back, with nothing to stop it.
- **An ephemeral port for the bank:** the committed artifacts, overrides and approvals (D30's digest) name :4100.
  Changing them is far beyond a test fix.

**Why.** Only one process can hold the port, so the files that need it must never overlap. A project with one
worker says so in the config, where the scheduler enforces it. The guard makes the next such file land there
automatically, or fail. The cost is wall time: the two files no longer overlap the browser files (about 2–3 minutes
on CI).

**Date.** 2026-12-13

## D79: The load test measures steady service with nothing broken, interleaved, from the database's own clock

(Step 15; docs/plans/step-15.md; reviewer decision 9 on the roadmap.)

**Decision.**
- **What a run is.** 200 transfers over the three banks in turn, with no chaos: no kills, no pauses, and every bank
  fault knob off. The observability stack is stopped, and the circuit breaker stays on at its production defaults.
- **The per-bank cap is raised to 8 for every bank during a run** (`UPDATE tenants SET max_concurrent = 8`; it is a
  column, D18, not an environment variable). 8 is the most workers in the matrix, so at most 8 jobs are active in
  all, and the cap can never bind. The values found are restored when the run ends, failure or not, and `run.json`
  records both.
- **Each run starts clean.**
  - The queue tables are truncated, the ledger is reset, and the bank's knobs are turned off.
  - The workers, API and bank are stopped at the end, so every run gets a fresh bank process and fresh worker
    containers.
  - Every worker is healthy before the first enqueue, so Chromium start-up is never timed.
- **The numbers come from the database's timestamps:**
  - **throughput** = terminal jobs ÷ (the last job's end − the first attempt's start);
  - **job duration** = a job's first attempt start to its last recorded end;
  - **the worker idle gap** = one attempt's end to the same worker's next attempt start. It measures what the
    dequeue costs (REPO_NOTES limitation 7).
- **The resources are sampled every ~3 s:**
  - `docker stats` for each container;
  - the Docker VM's CPU busy share and available memory, read from `/proc/stat` and `/proc/meminfo` inside the
    Postgres container (a container sees the VM kernel's figures);
  - the host's free memory and CPU.
- **The order.** A labelled warm-up (4 workers, 40 jobs) is discarded from every figure. Then 3 passes over 1, 2,
  4, 6 and 8 workers, each pass in that order. The figure for a worker count is the median of its 3 runs, with
  the min–max shown.
- **One matrix, one commit.**
  - The runner refuses a folder holding runs from another commit. A run that fails the oracle stays in the summary.
  - It also refuses a dirty tree, and stops after any run whose stamp differs from the one it started with.
  - Why: the first matrix was discarded for exactly that. Two tracked docs were edited while it ran, so its 15
    measured runs are stamped `+dirty` and only the warm-up is clean
    (`evidence/load-test/discarded-first-matrix/`). The image was the same, but the stamp cannot show it.
- **The 8-worker point** runs with the worker `mem_limit` unchanged (700m). An OOM there would be a finding, never
  a reason to lower a limit.

**Alternatives considered.**
- **Reusing `chaos.ts` with no kills:** its families all inject something (kills, a pause, or bank faults), and its
  judge is built around them. A plain run harness is smaller and says what it measures.
- **Enqueueing all 200 jobs before starting the workers:** the first jobs would then wait for Chromium to start,
  and start-up would land in the throughput. Healthy workers first, then the enqueue, times only the work. The enqueue
  ran at about 60 jobs per second in the smoke run (12 in 189 ms), more than ten times what 8 workers take, so it
  never starves a worker.
- **Throughput from host-side polling:** it would be quantized to the poll interval. The database's timestamps
  are exact, and every other figure in the fleet's evidence already uses them.
- **Each worker count's 3 runs back to back:** slow drift on the laptop (heat, background work) would land on one
  count. Interleaving spreads it across all of them.
- **A random order per pass:** this balances drift no better over 3 passes, and the fixed order is easier to read
  in the log.

**Why.** The question is where throughput stops growing, and why. A clean, fault-free run with the cap out of the
way isolates what the fleet itself can do on this machine. The VM's own CPU and memory figures, and the per-container
breakdown, name the resource that runs out.

**Date.** 2026-12-14

## D80: On this laptop, throughput stops growing past 4 workers because the CPU runs out

(Step 15: the finding of the load test in D79. The evidence is `evidence/load-test/summary.md`, all 16 runs on `991981f`.)

**Decision.** The fleet's measured throughput on the builder's laptop is the following. Each figure is the median
of 3 runs, with the min–max in brackets:
- 1 worker: 33.4 (24.3–34.3) jobs/min;
- 2 workers: 56.3 (49.4–57.8);
- 4 workers: 74.7 (61.4–92.6);
- 6 workers: 77.4 (73.2–97.1);
- 8 workers: 79.2 (76.2–95.3).

Against 1 worker, that is 1.68×, 2.24×, 2.32× and 2.37×, where ideal scaling is 2×, 4×, 6× and 8×. Past 4
workers, each step adds at most 4 %. **The bottleneck is CPU.** Docker's 8 CPUs are the host's 8 logical
processors, which are 4 physical cores (`cpu-topology.txt`), and one Chromium worker uses about 1.2 CPUs. All 15
measured runs, and the warm-up, passed the ledger oracle: 3,040 transfers, 0 duplicates, 0 lost, no OOM and no breaker
open.
So the documented operating point on this machine is **4 workers**. 6 and 8 work correctly but buy almost nothing.

**What shows it is the CPU.** These are medians at 1 → 4 → 8 workers:
- **The CPUs fill up.** The VM is 22 → 65 → 86 % busy; the host is 33 → 77 → 93 % busy.
- **Each worker gets less CPU.** About 120 % per worker up to 4 workers, then 95 % at 6 and 77 % at 8.
- **Each job takes longer.** p50 job time is 1.7 → 3.1 → 5.5 s. Twice the workers at twice the job time is the same
  throughput.
- **Each job costs more CPU time.** The VM's CPU-seconds per job are 3.16 → 4.15 → 5.31. Every job does the same work,
  so each CPU-second did less: more processes per core, and past 4 busy CPUs the extra ones are hyperthreads.

**What it is not**, each measured at 8 workers:
- **Not memory.** A worker peaks at 230 MiB, against a 700 MiB limit. The VM keeps at least 1,060 MiB available.
  No container was OOM-killed.
- **Not the mock bank.** Its mean is 16 % of one core, with a peak of 70 %. As a single Node process its ceiling is
  100 %. It is not the bottleneck here.
- **Not Postgres:** 11 % of one core.
- **Not the API:** 18 %.
- **Not the dequeue.** A worker's idle gap between jobs is 28 ms at p50, about 0.5 % of a 5.5 s job. REPO_NOTES
  limitation 7 (the hot tenant) costs nothing measurable at this scale.
- **Not the per-bank cap.** It was raised to 8, so it could not bind.

**Drift: the first pass ran faster.** At 4, 6 and 8 workers the first pass ran 92.6, 97.1 and 95.3 jobs/min, at
3.2–4.3 CPU-seconds per job. The later two passes ran 61.4–79.2, at 4.15–5.44.
- So the same jobs cost up to 60 % more CPU time later in the hour. That is what a slower processor clock looks
  like: a laptop on sustained load lowers it once its turbo budget or its temperature runs out.
- The clock was not recorded, so that cause is a likely one, not a proven one.
- The discarded first matrix showed a similar pattern: its first pass was the fastest at 2 and 4 workers.
- The interleaved order (D79) did its job. Each worker count got one first-pass run, and the medians at 4–8 workers
  are the later passes.
- Within passes 1 and 2 the curve is flat from 4 to 8 workers (+3 % and +2 %). Pass 3's 4-worker run is the lowest
  of the three (61.4), and pass 3 climbs from it to 79.2 at 8, the level pass 2 had already reached. In
  every pass, 6 and 8 workers land within 9 % of each other (−2 %, −2 %, +8 %).
- run-01-w1 (24.3 jobs/min, the first run after the warm-up) is slow at 4.71 CPU-seconds per job. The cause is not
  known; it is the minimum of the 1-worker spread and does not move the median.

**Alternatives considered.**
- **Reporting the best run (97 jobs/min at 6 workers).** It is real, but it is the first pass on a cool machine.
  The median is what the laptop sustains.
- **Raising Docker's CPUs or memory.** Docker already has every logical processor, and memory is not what binds.
- **Rerunning until the drift goes away.** It is a property of this machine under sustained load. A rerun would
  reproduce it, and both matrices did.
- **Recording the processor clock** (Windows' `% Processor Performance` counter) to prove the drift's cause. This is
  worth adding to the sampler before the next measurement on this laptop. It is listed as an open question, not built
  here.

**Why.** The brief asks for "where it stops growing and why", with an honest number rather than a big one. The
numbers say plainly that the fleet's own parts (the queue, the dequeue, Postgres, the bank) are far from their
limits, and that a laptop with 4 cores runs out of CPU for browsers at 4 workers. More throughput means more cores,
which here means more machines (FLEET_DESIGN, "Beyond one machine").

**Date.** 2026-12-14

**Amendment (Step 16, 2026-12-13, the reviewer's answers on Step 15).**
- **No clock recording.** The drift's cause is stated as "likely thermal throttling, not measured", in FLEET_DESIGN
  too. The alternative above stays unbuilt.
- **The README's load-test row** says it: "4 workers is the operating point on this laptop; beyond that, add CPU or
  machines."

## D81: Credential values are masked out of every replay screenshot, from the capability's redacted inputs, fail closed

(Step 16; docs/plans/step-16.md section 1; REPO_NOTES known limitation 1.)

**Decision.**
- **What is masked comes from the artifact.** `runReplay` reads the capability's inputs marked `redact: true`
  (`sensitiveKeysFromInputs`, the same helper that redacts evidence) and passes their values from `params` to
  `WebSurface.launch({ maskValues })` (`screenshotMaskValues`). No selector is written down anywhere. It is not a
  `runReplay` option: every caller gets it, and it changes only screenshot pixels. With no redacted input, screenshots
  are taken exactly as before.
- **What counts as showing a value.** Before each screenshot, one read-only `evaluateAll` per frame over
  `body, body *` (`planFrameMasks`, `src/surface/screenshotMask.ts`) flags:
  - every `input` or `textarea` whose current value contains a mask value, and a `select` whose text does. A
    password field is masked too: its dots show the length;
  - the smallest elements whose text contains one: the element's `textContent` does and no child element's does. A
    value split across tags (`Signed in as <b>al</b>ice`) masks the whole line.

  Matching ignores case, so CSS `text-transform` cannot hide a match. Over-masking is the safe direction. Each flagged
  element is passed to `page.screenshot({ mask, maskColor: "#FF00FF" })` as `nth(i)` of that same locator. The bank's
  DOM is never changed.
- **The gate, fail closed.** A masked screenshot is kept only if:
  - no flagged element's rendered text (a `Range` over its contents) lies outside its own box, unless the element
    clips that axis (an overflow Playwright's box would not cover); and
  - the plan made again right after the screenshot is identical (the URL and every frame's indices), so each `nth(i)`
    covered the element it was planned for.
  
  Otherwise it is retried, 3 times in all, and then replaced by a solid mask-colour PNG of the viewport
  (`solidPng`). `screenshotFullMasks` counts these, and the run's `result` evidence entry records the count when it is
  not 0. A planning error never yields an unmasked screenshot. A screenshot error still throws as before (D8's retry
  applies to masked screenshots too).
- **Tests.**
  - `src/surface/mask.test.ts` (Chromium): the PNG is decoded in the browser, and the pixels inside each element's
    measured box are counted.
  - `src/surface/webSurface.test.ts`: the gate on a fake page.
  - `src/replay/replay.test.ts`: a member-lookup replay against the mock bank. Screenshots 1–4 (the typed User ID,
    then "Signed in as operator") carry the mask colour; the member page carries none.
  - **Mutant 18** drops the mask list. It is caught by 8 tests in all three files. CI's mutation-check job now
    installs Chromium for it.

**Not covered** (REPO_NOTES): text drawn into a `<canvas>`, CSS-generated content (`::before`), closed shadow roots,
and an ancestor that clips an element's overflow (it is counted as escaping, so it gives a solid image: safe, not
precise). Discovery's screenshots are not masked: discovery starts with no capability, so it has no redacted inputs
yet (an open question for the reviewer).

**Alternatives considered.**
- **Hard-coded selectors** (`text=Signed in as`): the instruction rules it out. Every bank shows the operator
  differently, and the artifact already knows which inputs are secret.
- **`getByText(value)` locators:** simpler, but they match the text of one element only, so a value split across
  tags would be missed, and there is no handle for input values.
- **Tagging elements with a data attribute, then masking by it:** writes into the bank's page. The `nth(i)` of one
  read-only locator needs no write.
- **Masking the whole page when anything is uncertain, by CSS (`style: html { opacity: 0 }`):** the page can override
  CSS; a PNG built in Node cannot be overridden.
- **An OCR check of each screenshot:** a new heavy dependency, and its own error rate. The geometric gate checks the
  thing that can go wrong (a box that does not cover its text, or a page that moved).

**Why.** CLAUDE.md: credentials never land in screenshots. The mock's credentials are fake, so committed evidence was
safe, but against a real bank every screenshot after login printed the operator's username. Driving the mask from the
artifact keeps the rule in one place: an input marked `redact` is hidden from evidence, logs and screenshots alike.

**Date.** 2026-12-14

## D82: postgres:17 and the Playwright base image are pinned by digest; the pin check checks the digests

(Step 16; docs/plans/step-16.md section 2; 13c reviewer decision 2.)

**Decision.**
- **The Dockerfile:** `ARG PLAYWRIGHT_DIGEST=sha256:1507cbfc…f525579`, the multi-arch index of
  `mcr.microsoft.com/playwright:v1.65.1-noble` (its amd64 image created 2026-11-13). Both stages are
  `FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble@${PLAYWRIGHT_DIGEST}`. The version stays in the
  tag, so the image still reads as what it is.
- **Postgres:** `postgres:17@sha256:ff871389…cdd3b4f` in `docker-compose.yml` and in every CI service container
  (`ci.yml` ×3, `crash-matrix-telemetry-dead.yml`). It is the index every run so far used locally (`PG_VERSION`
  17.11, created 2026-11-05). The tag has since moved to `97fb5337…`. Pinning what was tested is not an upgrade, and
  adopting the newer image is a later, reviewed step (D61).
- **`check:playwright-pin` checks, offline** (`scripts/lib/playwrightPin.ts`):
  - `PLAYWRIGHT_DIGEST` is `sha256:` and 64 lower-case hex;
  - every `FROM` is exactly the Playwright image by version and digest;
  - every `image: postgres…` in Compose and the workflows is `postgres:<major>@sha256:<64 hex>`, all the same.
- **`--online`** also asks the registry (`docker buildx imagetools inspect`) that each pinned digest resolves, and
  whether its tag still points at it. A moved tag is reported, not failed. CI runs the offline check; the `docker`
  job's build proves the digest exists. Evidence: `evidence/step-16/image-pins/`.

**Alternatives considered.**
- **Pin to the tag's current digest** (postgres `97fb5337…`): that is an upgrade nobody tested, and D61 keeps
  upgrades in their own step.
- **`--online` in CI:** a tag moving upstream would turn a required check red with no change in the repo.
- **A table of known digests per Playwright version in the check:** a second copy of the pin, which would need its
  own check.

**Why.** A tag can be re-pushed, a digest cannot: the image a run used is then exactly the image the next run uses,
locally and in CI, like the observability images (13c).

**Date.** 2026-12-14

## D83: The replica (the container's hostname) is an attribute on every worker span

(Step 16; docs/plans/step-16.md section 3; 13c reviewer decision 7.)

**Decision.** `OtelTelemetry` takes `replica` in its configuration and adds `replica: <value>` to every span it
starts. The worker passes `os.hostname()`, which is the container's id in Compose. It is the emitting process's
replica, like `service.instance.id`: a recovering worker's `job.attempt.recovered` span carries the recoverer's
replica, and the dead worker's replica is still the prefix of its `worker_id`. `names.ts` lists it as
`PROCESS_SPAN_ATTRIBUTES`: no caller can set or overwrite it (it is on no span's allowlist), and the redaction test
allows it on every span. A value that is not a plain identifier is dropped, like any attribute. The API sets none.

**Alternatives considered.**
- **A resource attribute (`host.name`):** semantically the usual home, and Jaeger shows resource attributes too. The
  reviewer asked for a span attribute, which every trace view and search shows on the span itself.
- **Per-name allowlist entries:** twelve edits for one per-process value, and a caller could then set it.

**Why.** 13c's decision 7 accepted that a restarted process counts as a different worker, and asked for a way to tell
"another process on the same replica" from "another replica". The worker id changes on restart; the hostname does
not.

**Date.** 2026-12-14

**Amendment (Step 17b, 2026-12-14; the Step 17b request): a synthesized span's `replica` is the DEAD worker's.** A
holder a recovery synthesizes for a dead worker (`job.attempt.recovered`, a synthesized `commit.verify`, a
synthesized `job.reconcile`) describes that worker, so `replica` is its replica, parsed from its worker id
(`<hostname>-<pid>-<4 hex>`, `replicaOfWorkerId` in `telemetryEvents.ts`), and the recovering process's own replica
is a second process attribute, `emitted_by_replica`. The caller passes `StartSpanOptions.synthesizedFor`; both stay
in `PROCESS_SPAN_ATTRIBUTES`, so no caller can set either through `attributes`. An id of another shape (a
`ROTE_WORKER_ID` override) gives no `replica` at all, never the recoverer's. `job.recover` is the recoverer's own
span and keeps its replica. Alternatives: the recoverer's replica plus a `dead_replica` attribute (what the request
ruled out: every other span's `replica` names the process the span is about, and a trace filtered on a replica
should show that replica's work); reading the hostname from `lease_owner` (the same string, one more query).
Tests: `telemetry.test.ts`, `telemetryEvents.test.ts`, `redaction.test.ts`.

## D84: Dead code by knip: exports used only in their own file are unexported; schemas and signature types stay

(Step 16; docs/plans/step-16.md section 5.)

**Decision.**
- **The tool, under D61.** `knip` 6.52.0, the newest published before 2026-12-06 (today − 7), run as
  `npm exec --before=2026-12-06 --package=knip@6.52.0 -- knip`, so its own dependencies resolve under the cooling-off
  too. It is not added to `package.json`: an audit, not a build tool. `knip.json` (committed) names the entry points
  its plugins do not infer: `scripts/*.ts` and `examples/*.ts`. Package scripts, Compose's commands, the worker and
  the vitest projects (every test file an entry) are inferred.
- **What it found** (`evidence/step-16/knip/before.txt`): **0 unused files, 0 unused dependencies**, 108 unused
  exports and 33 unused exported types. Every finding was checked: `before-classified.tsv` counts each name in its own
  file and in every other tracked file, docs and mutation patches included.
- **Unused exports, 93 removed** (one commit):
  - 89 `export` keywords dropped where the value is used only inside its own file (SQL constants, defaults, test-env
    constants, helpers). `tsc --noUnusedLocals` then reports nothing, so none of them was dead outright: each is still
    used where it is declared. The list is `evidence/step-16/knip/unexport.log`.
  - 4 value re-exports dropped from `src/telemetry/index.ts` (`DEFAULT_METRICS_HOST`, `DEFAULT_BATCH`,
    `closedByHolder`, `holderIdOf`); the last two are still exported from `orphans.ts`, whose test imports them.
  - Mutation patches 08 and 17 quoted `export const …` as context. Their context lines were updated; all 18 apply.
- **Unused exported types, 1 removed** (one commit): `SpanAttributeValue`, declared and used nowhere.
- **Kept, with the reason** (`evidence/step-16/knip/after.txt` lists exactly these 47):
  - **15 Zod schemas:** the artifact's parts (`LocatorStrategySchema`, `ActionSchema`, `ValueRefSchema`, `StepSchema`,
    `TypedValueTypeSchema`, `TypedParamSchema`, `TypedOutputSchema`, `BusinessOutcomeSchema`,
    `RecoverableRuleSchema`), the `ReplayResult` union's (`FailureCategorySchema`, `CommitUncertainSchema`), the
    `status/` files' (`ConfidenceRunRecordSchema`, `ApprovalStatusSchema`, `CapabilityStatusSchema`) and the jobs
    table's state (`JobStateSchema`). CLAUDE.md is schema-first: one definition is the type, the JSON and the runtime
    validator. Each part of a persisted shape stays importable on its own, for a future surface or tool that builds or
    checks one part.
  - **4 inferred types beside those schemas** (`FailureCategory`, `CommitUncertain`, `ApprovalStatus`, `AttemptRow`):
    the same convention, a schema and its `z.infer` type side by side.
  - **28 types that name a parameter, an option, a field or a return value of an exported function, class or type**
    (checked line by line: `evidence/step-16/knip/kept-types.txt`; `IrreversibleHooks`
    and `StepHooks` in `ReplayOptions`, `PolicyRule`, `CatalogQueueOptions`, the telemetry seam's `TelemetrySettings`,
    `TraceSinkConfig`, `OtelTelemetryConfig`, `SpanParent` and the orphan types, `BatchConfig`, `LedgerRow`, and the
    rest). Unexporting them is legal TypeScript, but a caller could no longer name the type of what it passes or
    gets back. They cost nothing at run time.
- **Proof:** `npm test` before the unexport commit (it touches the worker, the queue and replay's neighbours;
  `test-logs/07`), `test:fast` before the type deletion (`test-logs/09`), the full mutation check at the end of the
  step (every patch applies and is caught), and knip again after (`after.txt`).

**Alternatives considered.**
- **Remove every knip finding:** it would unexport the schema parts and the signature types above, which the code
  uses through the exported shapes.
- **Add knip to devDependencies and CI:** a new required gate is its own decision, and a dependency addition goes
  through D61's own step. The committed `knip.json` makes the audit repeatable meanwhile.
- **Leave exports alone:** an export no file imports reads as API. Unexported, the file says what is internal.

**Why.** The roadmap asked for dead code removed with knip. It found no dead files or dependencies; what it found was
visibility, and narrowing it costs nothing at run time and makes each module's real surface visible.

**Date.** 2026-12-14

## D85: Scope changes on Day 4: the evidence diet dropped, lookup 1.3.0 deferred, a repo tidy added to Step 17

(Step 16; docs/plans/day4-roadmap.md "Scope changes"; the reviewer's instruction for Step 16.)

**Decision.**
- **The evidence diet is dropped.** A full clone's `.git` is **23.2 MiB**, against **153.6 MiB** checked out
  (150.3 MiB of it `evidence/`), measured by `scripts/clone-size.ts` on `main` at `dea79b0`
  (`evidence/step-16/clone-size/summary.md`). Git stores each distinct content once, compressed: the 10,855 evidence
  files hold 5,419 distinct contents. Moving files to Release assets would save a reader little and cost every link.
  The reviewer's figures were ~24 MB and ~185 MB; the clone matches, and the checkout is smaller because the script
  counts tracked files only.
- **`transfer-history-lookup` 1.3.0** (reading every duplicate's reference) is deferred: a documented follow-up in
  FLEET_DESIGN's "What is guaranteed, and what is not". It changes what a job records, not what is detected.
- **Step 17 gains a repo tidy, moves only:** `evidence/proof/` (only what the README and FLEET_DESIGN cite, renamed
  without "step"/"day"), `evidence/history/` (the rest), `docs/history/` (the plans and REPO_NOTES; DECISIONS.md
  stays), every link rewritten by a script and checked by `check:links`, and no step/day name in a path the README or
  docs link.

**Alternatives considered.** Building the diet as planned: the measurement removed its reason.

**Why.** The reviewer's call, recorded with the measurement behind it.

**Date.** 2026-12-14

## D86: The one failure in Step 16's logged runs: the breaker status test pinned a wall-clock countdown

(Step 16; docs/plans/step-16.md section 6; `evidence/step-16/flakes.md`.)

**Decision.**
- **Named.** `src/cli/breaker.db.test.ts` > "status: exit 0 with no breakers; exit 1 and a row per breaker when one is
  not closed; --json" failed once, in `test:fast` run 08 (985/986). It is the only failure in the step's logged runs.
- **Cause.** The test opens a breaker with `open_until = now() + 45 s`, then runs `rote breaker status` as a new
  process and matched the "cooldown left" column with `4\d s`. That column counts down in wall time while the process
  starts; under the full suite's load the start took over 5 s and the CLI printed `39 s`. The CLI was right.
- **Fix.** The test measures the time from just before the insert to the CLI's exit and requires
  `floor(45 − elapsed) − 1 ≤ cooldown left ≤ 45` (1 s for Postgres's clock, in Docker's VM, against the host's). The rest
  of the row is matched exactly as before. No other test pins a wall-clock countdown (searched).
- **Every run of the step keeps its full log** in `evidence/step-16/test-logs/`, passing or not.

**Alternatives considered.**
- **A longer cooldown (`interval '1 hour'`) and a looser regex:** it hides the dependence on start-up time instead of
  bounding it, and a wrong cooldown in the right range would pass.
- **Freezing the clock:** the CLI is a separate process reading Postgres's `now()`; there is no clock to freeze.
- **Raising the test's timeout:** the test did not time out; the value it read had changed.

**Why.** The instruction: if any test fails even once, name it and fix its cause. The cause was the test reading a
value that depends on how fast a process starts.

**Date.** 2026-12-14

## D87: Discovery masks the credentials it is given, from its first screenshot

(Step 17; `docs/history/plans/step-17.md` section 1; the reviewer's answer 2 on Step 16.)

**Decision.**
- Discovery's login becomes `DiscoveryOptions.credentials` (`{ username, password }`), defaulting to the mock bank's
  `operator` / `operator`, which its system prompt hard-coded before. The prompt is built from it.
- Both values go to `WebSurface.launch({ maskValues })`, so every screenshot discovery takes is masked by D81's code:
  the same per-element masks, the same fail-closed solid image. The surface is launched with them, so the first
  screenshot is masked too. Nothing new in `WebSurface`.
- The masked screenshot is also the image sent to the model. The model already holds the values (its prompt), so it
  loses nothing it needs; the accessibility snapshot and visible text it is sent are unchanged.
- Discovery's final evidence entry records `screenshotFullMasks` when any screenshot fell back to the solid image, like
  replay's `result` entry.
- `DiscoveryOptions.client`, optional, replaces the Anthropic client, so a test scripts the model's turns with no API
  key. The CLI passes neither option.
- Tests: `src/agent/discoverMask.test.ts`. Mutant 19 drops `maskValues` from discovery's launch; the test catches it.

**Alternatives considered.**
- **Masking only the password:** the username is a credential too, and the home page prints it ("Signed in as …").
- **Masking only what the model marks `redact: true`:** the marks come after the first screenshots, and from the
  model; the values given up front are known before any page loads.
- **Keeping the credentials hard-coded in the prompt and masking the same literals:** two copies of one secret that
  can drift apart.

**Why.** The reviewer's answer: discovery is given the credentials up front, so it can mask them from the start, and it
must fail closed the same way replay does.

**Date.** 2026-12-14

## D88: The crash-matrix script enforces the screenshot rule

(Step 17; `docs/history/plans/step-17.md` section 2; the reviewer's answer 5 on Step 16.)

**Decision.**
- Committed crash-matrix evidence keeps the PNGs of every failing scenario plus one canonical passing scenario's,
  `after-submit` (12c's choice: the crash-after-Submit path), or the first passing scenario in run order when the run
  did not include it or it failed. Every `run.jsonl`, log and JSON file is kept.
- `scripts/crash-matrix.ts` applies it at the end of every run (`scripts/lib/screenshotRule.ts`) and writes
  `screenshots-pruned.txt`. `--keep-all-screenshots` keeps everything for a debugging run, and the file says so.
- `npm run crash-matrix:prune -- <dir>` applies the same code to a run already on disk, reading the verdicts from its
  `matrix.md`. It pruned `evidence/step-16/crash-matrix/` (now `evidence/proof/crash-matrix-5s-2s/`): 594 PNGs to 20.

**Alternatives considered.**
- **Pruning by hand after each run (12c to 16):** Step 16 forgot. A rule a person must remember is the one that slips.
- **A CI check over committed evidence:** it would flag older matrices committed before the rule (Step 14's still
  holds 594, an open question), and it catches the slip after the commit, not before.
- **Not copying screenshots at all:** a failing scenario's screenshots are what a reader needs.

**Why.** The rule existed but was applied by hand; the script now cannot forget it.

**Date.** 2026-12-14

**Amendment (Step 17b, 2026-12-14; Step 17 open question 2): the two older matrices pruned too.**
`npm run crash-matrix:prune` on `evidence/history/step-14/crash-matrix/` and
`evidence/proof/telemetry-failure/crash-matrix-telemetry-dead/`: both 23/23, so each keeps the canonical
`after-submit` scenario's 20 PNGs; 574 deleted from each, 1,148 in all (6.5 MiB to 0.2 MiB each). Each folder's
`screenshots-pruned.txt` lists the counts per scenario. Seven matrices from before the rule (Steps 7–12) still held
all theirs: 111 to 594 each, 3,284 in all, `evidence/proof/crash-matrix-30s-10s/` (594) among them. They were not
part of the request; whether to prune them was a question for the reviewer.

**Amendment (Step 17b review round, 2026-12-14): the seven pruned too, on the reviewer's answer.** Counts are PNGs
before → kept:

| Matrix | Before | Kept |
| --- | --- | --- |
| `evidence/history/crash-matrix/before-day2/` | 111 | 111 (15 of 16 failing, all kept; `after-complete` canonical) |
| `evidence/history/crash-matrix/step-08/` | 243 | 10 |
| `evidence/history/crash-matrix/step-09/` | 554 | 20 |
| `evidence/history/crash-matrix/step-10a/` | 594 | 20 |
| `evidence/history/crash-matrix/step-10b-final-5-2/` | 594 | 20 |
| `evidence/history/step-12/crash-matrix/` | 594 | 20 |
| `evidence/proof/crash-matrix-30s-10s/` | 594 | 20 (its canonical `after-submit` run, as the reviewer asked) |

3,063 deleted, 221 kept. No doc linked a PNG in any of them. Checked over every committed `matrix.md`: each matrix now
holds only its failing scenarios' and one canonical run's PNGs. The four `ci-linux-*` runs hold none; 12c, 13b and 13c
were pruned by hand at the time (`crash-matrix-pruned.txt` beside them).

## D89: knip is a pinned devDependency, run by `npm run deadcode`; not a CI gate

(Step 17; `docs/history/plans/step-17.md` section 3; the reviewer's answer 4 on Step 16.)

**Decision.**
- `knip@6.52.0`, exact, installed with `--before=2026-12-07` (D61's 7-day cooling-off; published 2026-12-05; the
  version Step 16's audit ran). The lockfile adds knip and its own dependencies, all dev, and moves one existing dev
  transitive, `tinyexec` 1.3.0 → 1.5.1 (`evidence/history/step-17/knip/lockdiff.txt`). `npm audit`: 0.
- `npm run deadcode` = `knip --config knip.json`. It lists the 15 exports and 32 types D84 kept, and so exits 1; a
  reader compares the list with D84's. It is a periodic audit, run by hand.

**Alternatives considered.**
- **A CI gate:** knip exits 1 on the kept findings, so a gate needs an ignore list kept in step with D84, and a false
  positive would block an unrelated change. The reviewer chose an audit.
- **`npx knip@<version>` each time (Step 16):** resolves knip's own dependencies fresh on every run, outside the
  lockfile and the cooling-off.

**Why.** The reviewer's answer: pinned and repeatable, but not a gate.

**Date.** 2026-12-14

## D90: The repo tidy: evidence/proof/, evidence/history/, docs/history/, by a script, moves only

(Step 17; `docs/history/plans/step-17.md` section 4; planned in D85.)

**Decision.**
- **`evidence/proof/`** holds only what the README and `docs/FLEET_DESIGN.md` cite, renamed without step or day
  names (`chaos-20-seeds/`, `crash-matrix-5s-2s/`, `breaker/demo-hard/`, …), plus this step's new runs
  (`observability/`, `mutation-check/`, `clean-clone-check/`). `evidence/README.md` is a new, short index of it.
- **`evidence/history/`** holds every other top-level entry, names unchanged, the old index as its `README.md`.
- **`docs/history/`** holds `plans/` and `REPO_NOTES.md`. `DECISIONS.md` stays in `docs/`.
- **`scripts/tidy.ts`**, committed, did it: `git mv` only (58 moves, 11,225 files; nothing deleted), then every
  relative link in every tracked `.md` file resolved from its file's old place, mapped, and written relative to its new
  place (71 links in 8 files), and `docs/history/MOVES.md`, the whole table.
- **`check:links`** reads `README.md`, `REPORT.md`, everything under `docs/` (the history included) and the evidence
  indexes. On the public docs (`README.md`, `REPORT.md`, `docs/FLEET_DESIGN.md`, `docs/OPERATING.md`,
  `docs/CAPABILITIES.md`) it also fails a linked path with a step or day name in it.
- **Not rewritten:** paths written as code (`evidence/step-14/…` in backticks, as in this file) and the ~135 code
  comments citing `docs/plans/…` or `docs/REPO_NOTES.md` (107 files, many in the fleet core, where even a comment
  change carries the full proof). `MOVES.md` maps each; an open question asks whether to rewrite them.
- **What else followed:** two tests that read committed evidence by path; four scripts whose default output was a step
  folder; the chaos tally's pointer text; `CLAUDE.md`. And a latent bug the staged tidy exposed: the evidence commit
  stamp's `git status` overflowed its 1 MiB buffer on 11,230 staged renames and stamped a dirty tree "unknown"; it
  now has 256 MiB.

**Alternatives considered.**
- **Moving by hand and fixing links by hand:** 11,225 files and 71 links; a script is repeatable and reviewable.
- **One `git mv` per file:** the same history, a far longer table; `git mv` of a folder records each file's rename.
- **Rewriting links in the evidence's own text files too (`check.txt`, logs):** those are records of a run, and
  their paths are the paths of their time.

**Why.** A reader opening `evidence/` sees the few runs behind the README's numbers first, and every link still
resolves, checked.

**Date.** 2026-12-14

**Amendment (2026-12-14): the evidence credential gate reads what a branch wrote, not what it moved.** Its git mode
listed every evidence file added, copied, modified or renamed since main, so the tidy's renames brought in the 37
`worker-inspect.json` files committed before D67 with the public `.env.example` fakes (kept as recorded), and the
gate failed on files nobody wrote. A pure rename (R100) is now skipped; a rename with a change is still read
(`writtenEvidenceFromNameStatus`, tested). Alternatives: rewriting those 37 files breaks "past evidence stays as
recorded"; an allowlist of paths would need updating on every move.

**Amendment (Step 17b, 2026-12-14; Step 17 open question 3): the code comments follow the move, proven
comment-only.** `scripts/comment-paths.ts` rewrote 158 pre-tidy paths in 157 comment lines in 112 files (106
TypeScript, 6 YAML / Dockerfile / PowerShell) through `docs/history/MOVES.md`.
- **Only comments are read:** a lexer finds them in TypeScript; in the `#` files only full-line comments outside a
  YAML block scalar, a here-string or a heredoc. A path is rewritten only when it is gone and its mapped place exists
  (so the new `evidence/README.md` stays).
- **The proof, or nothing is written:** the project's own `tsc` emits the whole tree (`tsconfig.typecheck.json`,
  tests included) with `--removeComments` before and after. All 251 files were byte-identical, and every changed file
  was covered. The `#` files' changed lines are all full-line comments. The report is
  `evidence/history/step-17b/comment-paths-report.txt`.
- **Kept on purpose:**
  - 12 paths on lines that state what the code does today: an `--out` default the code still builds, a usage line
    naming it, `collect()`'s own behaviour. Rewritten, each would contradict the code beside it. A reviewed `LIVE`
    list keeps them, and a stale entry fails the run.
  - 21 paths that exist today or that no row maps.
  - `db/migrations/*.sql` (10 comment lines): forward-only, never edited once applied.
  - The tidy's own files, whose old paths are the move table.
  - String literals.
- **Alternatives:**
  - **A parser library** (`oxc-parser`, `esbuild`): only transitive here, and TypeScript 7 has no JS API. The
    compiler's own emit is the stronger proof anyway.
  - **Leaving the comments:** every reader of a fleet-core file would need MOVES.md to follow a citation.

## D91: The proof pictures: the trace shows A's intent (and its Submit when it survives); the dashboard is taken later in the run

(Step 17; `docs/history/plans/step-17.md` section 5; 13c reviewer decisions 6 and 10.)

**Decision.**
- **The trace picker** (`scripts/lib/proofPick.ts`) ranks first the jobs whose trace still holds both worker A's
  `commit.intent` and its Submit `capability.step`, then those holding the intent, then the Submit. The proof script
  **requires the intent** (else: rerun with a new drawn seed; `--accept-partial-trace` waives it) and **prefers** the
  Submit; `pick.json` records what was required, what was preferred, and what the pick showed.
- **The dashboard** is taken while the chaos run is still going, once it has shown at least 4 kills, 3 recovered
  crashes and 1 verify decision (`--dashboard-min-kills`, `--dashboard-min-recoveries`, `--dashboard-min-verify`), not
  at the first kill. Kills are counted from the chaos child's own `kill` event lines. Recovered crashes are
  `rote_worker_crashes_total` (counted by the worker that recovered the job: the "Crash budget in use" panel); verify
  decisions are `rote_recoveries_total` (already_done / resubmitted / escalated: the "Recoveries" panel). Each counter
  is read as the larger of its `increase()` and `max_over_time()` lower bounds: a restarted worker's series first
  appears already at 1, which `increase()` cannot see, and a killed worker's series resets, which `max_over_time()`
  cannot see.
- **`--jobs` and `--duration`** are passed through to the chaos run (defaults unchanged: 100 and 150 s). The proof
  run used 300 transfers over 450 s.
- **The run** is on the committed final code, so its stamp is clean, straight into `evidence/proof/observability/`.

**Alternatives considered.**
- **Requiring the full story (intent and Submit):** what the plan first did. The Submit's span ends only when the
  confirmation page shows; step-12 (median 139 ms) and the completion follow inside the 500 ms export delay, so a
  kill late enough for the Submit to have been exported is almost always after the job completed. 0 of the first 4
  qualifying traces showed it. The request was that the picker *prefer* it.
- **Requiring the full story in `rowCandidates`:** it is a property of what Jaeger received, not of the rows; the
  ranking is where it belongs, and the script decides how strict to be.
- **Recoveries from `rote_recoveries_total` alone:** it counts verify decisions only, a few per run (3 in attempt 2,
  of which Prometheus saw 2): the trigger never fired.
- **Re-drawing seeds at 100 jobs:** a trace candidate needs a kill between a job's commit intent and its completion,
  a second or two per job; a 150 s run holds one or two. Attempts 5 to 9 had none that qualified.
- **The dashboard after the run:** the time range would show every kill, but the picture would no longer be "during"
  a run, and workers alive would read 4.

**Why.** 13c's trace lacked A's Submit (the kill took that export batch), and its dashboard was taken at the first
kill. The README's two pictures should show the fleet's central story as it happened. Twelve attempts, each kept in
`evidence/history/step-17/`, taught the thresholds and the run length; the twelfth (seed 1174209424, 300 transfers,
42 kills, 300/300 ok) picked a job whose trace shows both the intent and the Submit, among 6 that qualified.

**Finding, for the reviewer.** Attempt 10 failed its chaos run on 13 unexplained orphan spans while the ledger read
300/300 ok: the worker that recovered a job was killed 751 ms after its recovery write, so the holder span it had
just emitted for the dead worker was lost too. D71's rule never explains an orphan under a `crashed` row. Unchanged
here; whether to explain it by the recovering worker's kill is an open question (FLEET_DESIGN.md, "Limits").

**Date.** 2026-12-14

**Amendment (Step 17b, 2026-12-14): the finding is answered by D92.** One correction to the record above: the kill
was *issued* 155 ms after the recovery write; 751 ms is when chaos logged the event, after `docker kill` returned.

## D92: An orphan is excused only by the kill of the worker that should have emitted its missing parent

(Step 17b; `docs/history/plans/step-17b.md` section 1; Step 17's open question 1, the reviewer's answer.)

**Decision.**
- **The rule.** An orphan span is excused ONLY when the worker responsible for emitting its missing parent was killed
  by the chaos schedule (`events.jsonl`) within the export window (3 s) after the write that should have produced it.
  Every other orphan still fails the run.
- **Who and which write**, per holder row (`emitterOf`, `src/telemetry/orphans.ts`):
  - a row its holder closed itself (`success`, `already_done`, ...): the holder, at its closing write (D71,
    unchanged);
  - a row a recovery closed `crashed` (T6.x, R1, R3): the RECOVERING worker, at the recovery write. That worker
    synthesizes the holder right after its transaction (D68). It is read from the row's `error`, which the recovery
    writes: `recovered by <id> (...)`, `re-claimed by <id>`, `(R3, <id>)` (`recovererOf`). The DB tests of
    `recover.ts` and `reconcile.ts` check `recovererOf` against the rows they write, so the text cannot drift from the
    rule. A `crashed` row that names no recoverer is unexplained;
  - `lease_lost`, `illegal_transition`, `handed_off`: nobody emits the holder, so nothing excuses the orphan (D71's
    amendment stands).
- **Still required:** the orphan is the row holder's own child, and its missing parent matches exactly one row.
- **The judge** (`scripts/lib/jaeger.ts`) looks for the kill on that worker's replica. Each finding says
  "after-complete window" or "recovery window", and names the worker and the kill.

**Measured.**
- **Step 17's attempt 10, judged again from its saved files** (`scripts/lib/jaeger.test.ts`): 70 orphans, 70
  explained.
  - Its 13 are explained by the kill of `rote-worker-2`, the recovering worker `fb4e3c8f3192-7-cd5c`. The kill was
    issued 155 ms after the recovery write (11:20:03.993Z) and returned 746 ms after it.
  - Without that kill, 28 fail: the 13, and 15 on job `717a0aa8` that the same kill explained under D71 (that
    worker's own `success` write, 15 ms before).
- **This step's standard chaos run with `--observability`** (seed 590105642,
  `evidence/history/step-17b/chaos-observability/`): PASS.
  - The oracle: 100/100 ok, 0 duplicates; the traces: 100/100.
  - 15 orphans on 1 job, all explained by the after-complete window (a kill 234 ms after the holder's `success`
    write). No recovering worker was killed in its own window in this run.

**Alternatives considered.**
- **The rule alone, without a kill, for a `crashed` row:** a recovering worker that never emitted the holder (a bug)
  would pass.
- **The dead holder's kill:** it is not the emitter. It died before its lease expired, so its kill is never in the
  window after the recovery write, and accepting it would excuse nothing real.
- **A column naming the recoverer** (`closed_by` on `job_attempts` / `job_verifications`): a migration in the fleet
  core for a telemetry judge. The recovery already writes its own name into `error`, and tests pin the text.
- **Leaving D71 as it was:** the README's Quickstart runs `chaos --observability`, so a stranger's run could fail on a
  telemetry-only gap while the ledger is correct (attempt 10: 300/300 ok).

**Why.** A telemetry-only orphan must never fail a correct run, and an orphan nobody can explain must always fail
one. The responsible worker is a fact the rows hold, and the kill is a fact `events.jsonl` holds; the rule asks for
both.

**Date.** 2026-12-14

## D93: Every run's default output goes under a git-ignored `evidence/runs/<script>/`

(Step 17b's review round; `docs/history/plans/step-17b.md` item 6; the reviewer's answer to the step's open
question 2.)

**Decision.**
- `src/evidence/runs.ts`: `defaultRunDir(script, ...parts)` = `evidence/runs/<script>/...`, the one place a default
  output folder is built. `.gitignore` ignores `evidence/runs/`.
- What moved, each to `evidence/runs/<the script's file name>/`, keeping its old leaf name:
  - the `--out` defaults of `chaos`, `crash-matrix`, `breaker-demo`, `evidence-day1-exit`, `mutation-check`,
    `observability-proof` and `verify-scenarios`;
  - the fixed outputs of `evidence-queue`, `evidence-tenant-confidence` and `evidence-transfer-replay`;
  - the CLI's evidence recorder (`discover`, `replay`, `catalog invoke`, `operator`): `evidence/<runId>/` became
    `evidence/runs/cli/<runId>/`. Under vitest it still writes to the OS temp folder.
- The examples in the "`--out` is required" messages (`chaos-seeds`, `load-test`) and the usage lines point into
  `evidence/runs/` too. `comment-paths`' `LIVE` list (D90 amendment) is empty, since no live comment names a
  pre-tidy folder any more.
- Committed evidence is moved deliberately: into `evidence/proof/` when the README or FLEET_DESIGN cites it, into
  `evidence/history/<step>/` otherwise.
- **Guarded** by `src/evidence/runs.test.ts`: `git check-ignore` agrees on `runs/` (and not on `proof/` or
  `history/`), and no non-test file under `scripts/` or `src/` builds a folder under `evidence/` with
  `path.join` / `path.resolve` except through `defaultRunDir`.

**Alternatives considered.**
- **Defaults into `evidence/history/`** (the question as first asked): a routine run would still create untracked
  files in a stranger's clone, and a commit would have to leave them out by hand.
- **No defaults at all** (`--out` required everywhere, as `chaos-seeds` and `load-test` do): the README Quickstart
  would need one more argument. A run that is only being looked at needs no name.
- **Leaving the CLI recorder at `evidence/`:** it is the most routine run of all, and it wrote straight into the top
  of `evidence/`, beside `proof/` and `history/`.

**Why.** The reviewer's answer: routine runs never recreate old top-level folders or clutter a clone, and committed
evidence is moved on purpose.

**Limit.** The committed capability artifacts still cite discovery transcripts at their pre-tidy
`evidence://evidence/<runId>/` paths. An artifact's content is bound to its approval digest, so they are left as they
are. A new discovery's transcript reference will name `evidence/runs/cli/<runId>/`, a folder that is not committed
until it is moved.

**Date.** 2026-12-14