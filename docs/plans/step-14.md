# Step 14 — the per-capability circuit breaker (plan, written before building)

Reads `CLAUDE.md`, `docs/FLEET_BRIEF.md` ("Per-bank limits and circuit breaker", Day 4, the amendments),
`docs/plans/step-13c.md`, `docs/plans/step-13.md` ("Reviewer decisions on 13c"), and `docs/plans/day4-roadmap.md`. It
also reads these entries in `docs/DECISIONS.md`:
- D18 (the per-tenant cap);
- D21 and D22;
- D39 (pure model and model-vs-real);
- D49 (the requeue backoff);
- D56 (the chaos families);
- D63–D66 (telemetry, including D65's `observe`);
- D69 and D73.

The plan is on `plan/day4`, from `main` at `862cb67`. The build branch is `feat/day4-14-breaker`, cut after approval.
**Nothing is built until this plan is approved.**

## Reviewer decisions (2026-12-12)

The plan is approved with these answers to section 12's questions and the roadmap's two. Where an answer changes the
design, the sections below are updated in place; this list says what changed and where.

1. **Tenant-c confidence: option A.** Tenant-c gets a `transfer` override that ranks the strategies that actually
   resolve there first, and the lookup's too if it also scores about 0. It is re-approved under the override-digest
   rules (D30), with fresh evidence that tenant-c runs now score well. **It lands before any worker records a breaker
   result** (commit 3, before commits 4–7).
   - Measured before building: `transfer-history-lookup` on tenant-c scores **0.1**
     (`evidence/transfer-history-lookup-1.2.0/runs/06-lookup-main-tenant-c`), and `member-lookup`'s tenant-c override
     ranks `roleName` first on every step, so it scores **0** by the same arithmetic. All three capabilities get a
     tenant-c ranking (section 2, item 2). The two tests that exist to show the fallback path
     (`multiTenant.test.ts`, `confidenceGate.test.ts`) keep showing it, from a fixture copy of the old ranking.
2. **Breakers are per (capability, tenant).** `breakers` and `breaker_events` gain `tenant_id`; the key is
   `(capability_id, tenant_id)`; every statement, the pure machine's key, the tests and the metric labels
   (`{capability, tenant}`) follow (sections 3–8).
   - A consequence that simplifies section 5: the dequeue already holds the **tenant's row lock** when it picks a job,
     so two dequeuers can never race for the same breaker's probe. `CLAIM_PROBE_SQL` keeps its conditional `UPDATE`
     (an operator `close` can still land between the pick and the claim); 0 rows now excludes the tenant, the
     existing retry, and no capability-exclusion list is needed.
   - The demo breaks **one** tenant's UI (`/control/ui-break/:mode?tenant=`), so the judge can check that the other
     tenants keep running (section 7).
3. **What counts as a failure:** replay failures, and errors after Submit (`commit_uncertain`): the bank is unhealthy
   even though the job goes to verify, so **T5 records a failure signal too**, in its own transaction. What does not
   count: `business_outcome` (the bank answered), worker crashes, `lease_lost`, `illegal_transition`. A bank outage
   opening the breaker is intended: jobs wait instead of burning attempts (section 4's table, section 6).
4. **The worker always collects the run's confidence** (amends D65). It is part of the run's result (`RunJobResult`),
   not telemetry; the telemetry-off equivalence test must still pass (section 4).
5. **Settings:** 5 consecutive failures, a 60 s cooldown, a window of the last 10 runs, at least 5 runs before
   confidence can trip, threshold 0.8. All configurable through the environment (`ROTE_BREAKER_*`, section 6), with
   these defaults.
6. **A probe finished by any path other than its own completion write reopens the breaker** (`probe_lost`). Its own
   completion write is T4 or, after decision 3, T5.
7. **Chaos:** the `standard` family fails the run on ANY breaker open. The bank-fault families expect a breaker to
   open, then half-open, then close, and their judge checks that sequence (section 7).
8. **The demo deck's slide** is done by the reviewer in chat in the final step; Step 17 only supplies the numbers
   (`day4-roadmap.md`).
9. **Step 15** runs 1, 2, 4, 6 AND 8 workers with the observability stack off, reports what happens at 8 (an OOM is a
   finding, not a failure), and records the actual per-worker memory (`day4-roadmap.md`).

## 1. What exists today, and a finding that blocks the brief's rule as written

**Already in the repo:**
- **`breakers` table** (`db/migrations/0001_init.sql`). Columns:
  - `capability_id` (the PK), `state` (`closed|open|half_open`), `consecutive_failures`;
  - `opened_at`, `probe_job_id` (an FK to `jobs`), `updated_at`;
  - a CHECK that an open breaker has `opened_at`.

  No code writes to it.
- **`rote_breaker_state{capability}`**, read by the API from `breakers` on its dedicated gauge pool
  (`src/telemetry/apiGauges.ts`, reviewer decision 2 of step 13). There is a "Breaker state" panel whose text says
  "no breakers yet (Day 4)".
- **The per-tenant cap** (D18): `tenants.max_concurrent`, 2 by default. It is enforced in `src/queue/dequeue.ts` by a
  recount under a tenant row lock, with exclude-and-retry. `dequeue.db.test.ts` has these tests:
  - 8 dequeuers at cap 2, never more than 2 active (sampled);
  - the forced write skew;
  - fairness;
  - `verifying` counts toward the cap.

  `evidence/step-05-queue/check.txt` measured the cap holding: 300 jobs, 16 dequeuers, at most 2 active per tenant
  over 2,045 samples. **Confirmed. Step 14 adds no cap code.** It adds a fleet-level measurement (section 7) and a
  link in the docs.
- **Run confidence**:
  - `computeRunConfidence(stepConfidence…)` (`src/confidence/score.ts`): the mean over steps of how far down its
    ranked strategy list each target resolved. 1 means the top strategy resolved; 0 means the last one.
  - `DEFAULT_CONFIDENCE_THRESHOLD = 0.8` (`src/confidence/store.ts`): the bar for auto-promotion, which needs 3
    consecutive runs at or above it.
  - In the fleet, replay reports the number only on `observe`'s `run_end` (D65 amendment). `runJob` passes `observe`
    only when telemetry is on (`src/worker/runJob.ts:163`).

**Finding (blocks the brief's rule as written).**
- Tenant-c, the hostile-markup tenant, has an empty `overrides/transfer.tenant-c.json`. Each of its 12 targeted steps
  resolves by its LAST strategy (`textAnchor`, or `css` for the table cell), so **every successful tenant-c transfer
  scores confidence 0** (`evidence/transfer-history-lookup-1.2.0/runs/05-transfer-main-tenant-c/run.jsonl`: 12 drift
  entries, confidence 0). Tenants a and b score 1.
- Chaos enqueues for the three tenants in turn (`scripts/chaos.ts:364`). So the rolling mean of `transfer`'s
  confidence sits near 0.67 in every run.
- The brief's rule, "rolling confidence below 0.8 opens the breaker", would therefore open `transfer`'s breaker in
  every chaos run, with nothing broken.
- Open question 1 asks for the fix. **This plan is written for the recommended answer (A).**

## 2. Scope

1. **Commit 1 (the instruction's first commit):** the two stale README pointers in code (REPO_NOTES, "The README
   rewrite"):
   - `src/telemetry/names.ts` line 2, "the README's metric table", becomes the metric table in `docs/FLEET_DESIGN.md`
     ("Telemetry").
   - `observability/grafana/dashboards/fleet.json`'s description, "(README, Fleet Day 3)", becomes
     `docs/FLEET_DESIGN.md`, "Observability".
   - The REPO_NOTES bullet is updated to say they are fixed.
   - Proof: `npm run test:fast` (not the fleet core).
2. **Open question 1's prerequisite** (answer A): give `transfer` a tenant-c override that puts the strategies that
   resolve on tenant-c first, then re-approve `transfer` for tenant-c. **Per reviewer decision 1, the same for
   `transfer-history-lookup` (0.1) and `member-lookup` (0) on tenant-c.**
   - The override only moves the strategy that resolved (`textAnchor`, or `css` for a table value) to the front, and
     keeps the others after it. The ones ahead of it before never resolved on tenant-c, so the same element is acted
     on: the run's behaviour is unchanged, only its score.
   - The override is bound to the approval by its digest (D30), so the approval is redone through the normal path
     (`rote catalog approve <id> --reason`), with a reason that cites the evidence.
   - **The evidence** (`scripts/evidence-tenant-confidence.ts`, `evidence/step-14/tenant-confidence/`): each
     capability on each tenant through `invokeCapability`, before the change (committed overrides), after it (before
     the approval: `approveUnattended`, a throwaway status dir), and after the approval (the committed gate). The
     script checks every run's status and confidence, and the ledger for the transfers.
   - A browser test pins each tenant's run confidence (section 8).
3. **The breaker**:
   - schema (section 3);
   - a pure state machine (section 4);
   - the dequeue (section 5);
   - T4 and recovery (section 6);
   - an operator command.
4. **Visibility:**
   - metrics from the database through the API;
   - span events and attributes;
   - the dashboard's breaker panels.
5. **The mock bank:** a `/control/ui-break/:mode` control, for the demo and the tests.
6. **The demo and its counterfactual,** run by a script with a pure judge (section 7). Chaos also gets two new
   things:
   - `summary.json` gains breaker fields;
   - the standard family requires 0 opens.
7. **Docs:**
   - D74–D77;
   - a paragraph in `FLEET_DESIGN.md`, and its "There is no circuit breaker yet" line rewritten;
   - one README Results line;
   - REPO_NOTES;
   - the documentation for 13c decision 5 (section 10).

**Out of scope:**
- **Breakers on the verify phase's lookups.** Verify is the safety path. It is never gated, and an open `transfer`
  breaker does not stop recovery, verify or reconcile of `transfer` jobs. Only new dequeues wait.
- ~~**Per-tenant breakers.** Open question 2 recommends them, and gives the exact delta.~~ In scope: reviewer
  decision 2.

## 3. Schema: `db/migrations/0010_breaker.sql` (forward-only)

```sql
-- 0010_breaker: the circuit breaker's state and its transition log (Step 14, D74-D76).
-- No code ever wrote `breakers` before this migration (the API only read it), and a row has no tenant to key it by
-- (reviewer decision 2: one breaker per (capability, tenant)), so any hand-made row is dropped.
DELETE FROM breakers;

ALTER TABLE breakers
  DROP CONSTRAINT breakers_pkey,
  ADD COLUMN tenant_id         text NOT NULL REFERENCES tenants (id),
  ADD CONSTRAINT breakers_pkey PRIMARY KEY (capability_id, tenant_id),
  ADD COLUMN open_until        timestamptz,                         -- now() + cooldown, set when it opens (database clock, D22)
  ADD COLUMN probe_started_at  timestamptz,
  ADD COLUMN recent_confidence double precision[] NOT NULL DEFAULT '{}',  -- the rolling window; double, so the model compares exactly
  ADD COLUMN opened_count      int NOT NULL DEFAULT 0 CHECK (opened_count >= 0),
  ADD COLUMN last_reason       text,
  ADD CONSTRAINT breakers_open_has_until     CHECK (state <> 'open' OR open_until IS NOT NULL),
  ADD CONSTRAINT breakers_probe_iff_half_open CHECK ((state = 'half_open') = (probe_job_id IS NOT NULL)),
  ADD CONSTRAINT breakers_probe_has_start    CHECK ((probe_job_id IS NULL) = (probe_started_at IS NULL)),
  ADD CONSTRAINT breakers_window_bounded     CHECK (cardinality(recent_confidence) <= 100),
  ADD CONSTRAINT breakers_window_in_range    CHECK (0 <= ALL (recent_confidence) AND 1 >= ALL (recent_confidence)),
  ADD CONSTRAINT breakers_reason_known       CHECK (last_reason IS NULL OR last_reason IN (
      'consecutive_failures', 'low_confidence', 'cooldown_elapsed', 'probe_succeeded',
      'probe_failed', 'probe_low_confidence', 'probe_lost', 'operator'));

-- One row per transition: the evidence that the breaker opened after N jobs is read from here, by a script.
CREATE TABLE breaker_events (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  capability_id        text NOT NULL,
  tenant_id            text NOT NULL REFERENCES tenants (id),
  from_state           text NOT NULL CHECK (from_state IN ('closed', 'open', 'half_open')),
  to_state             text NOT NULL CHECK (to_state   IN ('closed', 'open', 'half_open')),
  reason               text NOT NULL,              -- the same set as breakers.last_reason
  job_id               uuid REFERENCES jobs (id),  -- the job whose completion, claim or loss caused it; NULL for operator
  worker_id            text,
  consecutive_failures int  NOT NULL,
  rolling_confidence   double precision,           -- NULL with fewer than min_samples in the window
  at                   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT breaker_events_is_a_change CHECK (from_state <> to_state)
);
CREATE INDEX breaker_events_by_breaker ON breaker_events (capability_id, tenant_id, id);
```

Every statement below that names a breaker names it by `(capability_id, tenant_id)`; where the SQL shows only
`capability_id`, read both (reviewer decision 2).

- **Changed existing code:** the `TRUNCATE` lists in `src/queue/testDb.ts`, `scripts/chaos.ts` and
  `scripts/evidence-day1-exit.ts` gain `breaker_events`.
- **Changed existing test:** `apiMetrics.db.test.ts` inserts a `half_open` row with no probe, which the new CHECK
  refuses. The test is updated to insert a probe job.
- `migrate.db.test.ts`'s table list gains `breaker_events`.

## 4. The state machine: `src/fleet/breaker.ts` (pure, no SQL, no clock)

Like D39, every decision is a pure function, and the SQL only locks, reads and writes.

```ts
type BreakerState = "closed" | "open" | "half_open";
interface BreakerRow { state; consecutiveFailures: number; recentConfidence: number[]; probeJobId: string | null }
type BreakerSignal = { kind: "success"; confidence?: number } | { kind: "failure" };
interface BreakerConfig { failures: 5; cooldownSeconds: 60; window: 10; minSamples: 5; confidenceThreshold: DEFAULT_CONFIDENCE_THRESHOLD }

breakerSignalFor(outcome: JobOutcome, confidence: number | undefined): BreakerSignal | null
onSignal(row, jobId, signal, cfg): { row; transition: { from; to; reason } | null }
onProbeClaim(row, jobId): { row; transition }        // open (cooled) -> half_open
onProbeLost(row): { row; transition }                // half_open, its probe ended without its own T4 -> open
onOperatorClose(row): { row; transition }            // any -> closed
dispatchable(row | undefined, jobId, cooled: boolean): boolean   // mirrors DISPATCHABLE_SQL exactly
rollingConfidence(window, cfg): number | null        // computeRunConfidence(window) once window.length >= minSamples
```

**Signals (`breakerSignalFor`).** A signal is about whether the capability works. It is never about the worker, and
never about the job's data.

| The attempt ended (T4 recorded it) | Signal |
| --- | --- |
| `succeeded` / `success` | success, with the run's confidence |
| `business_outcome` (for example, "no such member") | **success**, with confidence. The capability worked, and the bank said no. This is the distinction the whole project rests on |
| `failure` (a `ReplayResult` failure, no `commitUncertain`), requeued or `failed` | failure |
| thrown and not aborted, before anything irreversible | failure |
| `aborted` (the worker is shutting down) | none |
| `invalid_job` (unknown capability, bad params) | none: the job's fault, not the capability's |
| `needs_human` from replay (a safety-gate escalation) | none |
| `verifying` (commit uncertain), not aborted: **recorded by T5** | **failure** (reviewer decision 3: an error after Submit means the bank is unhealthy, even though the job goes to verify) |
| `verifying` after an abort (the worker's own shutdown) | none |
| a crash, `lease_lost`, `illegal_transition` | none: T4 and T5 record nothing for these |

`breakerSignalFor` reads only the `JobOutcome`, so the table is one pure function: `succeeded` and `business_outcome`
are a success; `needs_human`, `invalid_job` and an `aborted` attempt are none; every other `queued`, `failed` or
`verifying` outcome is a failure.

**Transitions** (K = `failures`, W = `window`, θ = `confidenceThreshold`):

| From | Event | To | Reason | Effects |
| --- | --- | --- | --- | --- |
| closed | failure, and `consecutive_failures + 1 >= K` | open | `consecutive_failures` | `opened_at = now()`, `open_until = now() + cooldown`, `opened_count + 1` |
| closed | failure, below K | closed | — | `consecutive_failures + 1` |
| closed | success | closed, or open if the window trips | `low_confidence` | `consecutive_failures = 0`; the confidence is appended, keeping the last W; it trips when `len >= minSamples` and the mean is below θ |
| open | any signal (a straggler that was dequeued before the trip) | open | — | none: stragglers never move an open breaker |
| open | a dequeue claims a job after `open_until` | half_open | `cooldown_elapsed` | `probe_job_id`, `probe_started_at` |
| half_open | the probe's success with confidence ≥ θ (or none reported) | closed | `probe_succeeded` | failures = 0; **the window is cleared** (otherwise the old low values would re-trip it at once) |
| half_open | the probe's success with confidence < θ | open | `probe_low_confidence` | a fresh cooldown |
| half_open | the probe's failure | open | `probe_failed` | a fresh cooldown |
| half_open | a non-probe signal (a straggler) | half_open | — | none |
| half_open | the probe job ended without its own T4 or T5 signal (recovery, verify, the crash cap, or a T4 with no signal such as `invalid_job`) | open | `probe_lost` | a fresh cooldown: an unproven probe proves nothing (reviewer decision 6) |
| any | `rote breaker close <capability> --reason` | closed | `operator` | everything reset |

A probe that only crashes (T6.1 requeue) or aborts stays the probe. Its job is queued again, and the dequeue lets that
job, and only that job, through (section 5). A worker's death says nothing about the capability.

**How "rolling confidence" reuses rote's score.**
- Each sample is the run's own `computeRunConfidence`. It is the same number the evidence log's `result` entry records
  and that auto-promotion counts.
- The rolling value is `computeRunConfidence(window)`, the same average applied to the last W runs.
- The threshold is `DEFAULT_CONFIDENCE_THRESHOLD`, imported, not copied.
- So a capability is promoted by 3 consecutive runs at 0.8 or above, and its breaker opens when its recent runs average
  below 0.8: one bar, used both ways.
- Only success and business-outcome runs add samples. A failure is already counted by K, and a failed run's
  confidence covers only part of the run.

**Getting the confidence without telemetry** (open question 4; reviewer decision 4: always). `runJob` always passes a
minimal `observe` that keeps `run_end.confidence`, and forwards to `stepObserver` when telemetry is on. `RunJobResult`
gains an optional `confidence`: part of the run's result, not telemetry.
- This amends D65 ("absent when telemetry is off"; "nothing reads anything back"). The observer is still synchronous
  and never awaited. The worker reads the number after `invokeCapability` has returned, not during the run.
- The equivalence test (D66) still compares like with like, because both halves now have the observer.

## 5. The dequeue: an open breaker holds its jobs without starving anything else

There is one predicate, defined once and inserted into three places: the tenant claim's `EXISTS`, the claim's
`ORDER BY`, and the pick. It sits exactly where the `not_before` test already does, and for the same reason: a tenant
whose only due jobs are held is never claimed in vain.

```ts
const DISPATCHABLE_SQL = (q: string) => `NOT EXISTS (
  SELECT 1 FROM breakers b
  WHERE b.capability_id = ${q}.capability_id AND b.tenant_id = ${q}.tenant_id
    AND ((b.state = 'open'      AND b.open_until > now())          -- cooling down: held
      OR (b.state = 'half_open' AND b.probe_job_id <> ${q}.id)))`; -- a probe is out: only the probe itself passes
```

- A (capability, tenant) with no row, or a `closed` one, is dispatchable.
- An `open` row whose cooldown has passed is dispatchable too: the job picked becomes the probe.

`PICK_JOB_SQL` becomes:

```sql
SELECT q.id, COALESCE(q.not_before, q.updated_at) AS ready_at,
       (SELECT b.state FROM breakers b WHERE b.capability_id = q.capability_id AND b.tenant_id = q.tenant_id) AS breaker_state
FROM jobs q
WHERE q.tenant_id = $1 AND q.state = 'queued' AND q.attempt - q.lease_crashes < q.max_attempts AND q.crashes < q.max_crashes
  AND (q.not_before IS NULL OR q.not_before <= now())
  AND ${DISPATCHABLE_SQL("q")}
ORDER BY q.created_at, q.id
LIMIT 1
FOR UPDATE OF q SKIP LOCKED
```

`CLAIM_TENANT_SQL`'s `EXISTS` and `ORDER BY min(created_at)` get the same predicate.

**Claiming the probe** runs after the pick and before `LEASE_SQL`, only when `breaker_state = 'open'`:

```sql
-- CLAIM_PROBE_SQL. Two dequeuers never race here: both would need the tenant's row lock, which the claim takes
-- FOR UPDATE SKIP LOCKED (reviewer decision 2 makes the breaker per tenant). The conditional UPDATE still guards
-- against an operator close (or anything else) landing between the pick and this statement.
UPDATE breakers
SET state = 'half_open', probe_job_id = $3, probe_started_at = now(), last_reason = 'cooldown_elapsed', updated_at = now()
WHERE capability_id = $1 AND tenant_id = $2 AND state = 'open' AND open_until <= now()
RETURNING consecutive_failures, recent_confidence
-- then, in the same transaction:
INSERT INTO breaker_events (capability_id, tenant_id, from_state, to_state, reason, job_id, worker_id, consecutive_failures, rolling_confidence)
VALUES ($1, $2, 'open', 'half_open', 'cooldown_elapsed', $3, $4, $5, $6)
```

- **0 rows** means the row changed between the pick and the claim (an operator close). `attemptOnce` returns the
  existing `{ kind: "exclude", tenantId }`: the try is rolled back (nothing was leased) and the loop retries without
  that tenant; the next dequeue sees the new state.
- **The bound** is unchanged: each retry excludes one more tenant, so at most |tenants| tries.
- `now()` is the transaction's start time, so the pick and the claim test the cooldown against the same instant.
- D18's guarantee becomes: dequeue returns null only when no unexcluded, unlocked tenant has a **dispatchable** due
  job within its cap.

**Why nothing starves:**
1. Held jobs stay `queued`. They are not active, so they take no tenant slot.
2. The pick skips them, so a tenant's younger jobs of other capabilities are leased in order.
3. The claim skips tenants whose only due work is held, so no dequeue is spent on them.
4. When the breaker closes, the backlog drains at the tenant cap's pace, like any other backlog.

Tests for this are in section 8.

**Lock order:**
- dequeue: tenant row, then job row (`SKIP LOCKED`), then the breaker row (only when claiming a probe);
- T4: job row, then attempt row, then the breaker row;
- the probe sweep and the operator command: the breaker row only.

Every path takes the breaker row last and holds at most one breaker row, and nobody holding a breaker row waits for a
job or tenant row. So there is no cycle, and no deadlock.

## 6. T4, recovery and the operator command

**T4** (`completeJob`) **and T5** (`completeIntoVerify`, reviewer decision 3). Each gets one optional, additive
input, `breaker?: { signal, config }`. Without it nothing changes, so every existing call site and test is untouched.
With it, inside the existing transaction, and only when the fenced `UPDATE jobs` matched its row (a fenced-out
completion never counts), the statements below run for the job's own `(capability_id, tenant_id)`, which the fenced
`UPDATE` returns:

```sql
-- B1: make sure the row exists (two first completions at once: ON CONFLICT settles it)
INSERT INTO breakers (capability_id, tenant_id) VALUES ($1, $2) ON CONFLICT (capability_id, tenant_id) DO NOTHING;
-- B2: lock and read. Under READ COMMITTED, after waiting for another holder, this returns the row as that holder left it.
SELECT state, consecutive_failures, recent_confidence, probe_job_id FROM breakers WHERE capability_id = $1 AND tenant_id = $2 FOR UPDATE;
-- (TypeScript: onSignal(row, jobId, signal, cfg), the pure function)
-- B3: write it. $5 = "this transition opens it"; times come from the database clock.
UPDATE breakers
SET state = $2, consecutive_failures = $3, recent_confidence = $4::double precision[],
    opened_at  = CASE WHEN $5 THEN now() WHEN $2 = 'open' THEN opened_at END,
    open_until = CASE WHEN $5 THEN now() + make_interval(secs => $6) WHEN $2 = 'open' THEN open_until END,
    probe_job_id     = CASE WHEN $2 = 'half_open' THEN probe_job_id END,
    probe_started_at = CASE WHEN $2 = 'half_open' THEN probe_started_at END,
    opened_count = opened_count + CASE WHEN $5 THEN 1 ELSE 0 END,
    last_reason  = COALESCE($7, last_reason), updated_at = now()
WHERE capability_id = $1;
-- B4: only on a transition: INSERT INTO breaker_events (…) VALUES (…)
```

- `COMPLETE_JOB_SQL`'s `RETURNING id` becomes `RETURNING id, capability_id, tenant_id`, and
  `COMPLETE_INTO_VERIFY_SQL`'s `RETURNING fencing_token` gains the same two. That is additive.
- `completeJobWithRetry` retries the whole transaction on a transient error, so a signal is recorded exactly once per
  recorded completion.
- `CompletionResult` gains an optional `breaker: { from, to, reason }` for the telemetry that follows.
- The worker computes the signal with `breakerSignalFor(outcome, runResult.confidence)`. Its config comes from the
  environment, with the defaults in brackets:
  - `ROTE_BREAKER_FAILURES` (5)
  - `ROTE_BREAKER_COOLDOWN_SECONDS` (60)
  - `ROTE_BREAKER_WINDOW` (10)
  - `ROTE_BREAKER_MIN_SAMPLES` (5)
  - `ROTE_BREAKER_CONFIDENCE_THRESHOLD` (`DEFAULT_CONFIDENCE_THRESHOLD`, 0.8)
  - `ROTE_BREAKER=off`, used only for the demo's counterfactual. Workers then record no signals. The dequeue predicate
    still reads the table, which stays empty.
  - A value that does not parse, or is out of range, stops the worker at start (like the lease settings), never a
    silent default.

**The lost probe** runs in the recovery sweep (`createRecoverySweep`, seam 4, every loop iteration), as one
statement:

```sql
WITH lost AS (
  SELECT b.capability_id, b.tenant_id, b.probe_job_id, b.consecutive_failures, b.recent_confidence
  FROM breakers b
  WHERE b.state = 'half_open'
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = b.probe_job_id
                    AND j.state IN ('queued', 'running', 'committing', 'verifying'))
  FOR UPDATE OF b SKIP LOCKED
), reopened AS (
  UPDATE breakers b
  SET state = 'open', opened_at = now(), open_until = now() + make_interval(secs => $1),
      probe_job_id = NULL, probe_started_at = NULL, opened_count = opened_count + 1,
      last_reason = 'probe_lost', updated_at = now()
  FROM lost WHERE b.capability_id = lost.capability_id AND b.tenant_id = lost.tenant_id
  RETURNING lost.*
)
INSERT INTO breaker_events (capability_id, tenant_id, from_state, to_state, reason, job_id, worker_id, consecutive_failures, rolling_confidence)
SELECT capability_id, tenant_id, 'half_open', 'open', 'probe_lost', probe_job_id, $2, consecutive_failures, NULL FROM reopened;
```

**Why it never releases a live probe.** A job becomes terminal only by a committed write. When that write is the
probe's own T4 with a signal, the same transaction has already moved the breaker off `half_open`. (T5 leaves the job
live in `verifying`, and has moved the breaker itself.) `FOR UPDATE` re-checks
`state = 'half_open'` against the latest row version, so the sweep finds nothing. A row that T4 is updating right now
is skipped (`SKIP LOCKED`) until the next sweep.

**The operator command:** `rote breaker status` and `rote breaker close <capability> --tenant <t> --reason <text>`
(`src/cli`), next to `rote jobs reverify`.
- `close` is one transaction: lock the row, `onOperatorClose`, write the row and the event.
- If a probe is still running, its T4 later lands on a `closed` breaker and counts as an ordinary signal.

**The race cases, each with a DB test:**

| Race | What happens | Test |
| --- | --- | --- |
| Two workers' T4 failures arrive at the K-th failure together | B2's `FOR UPDATE` serializes them. The second reads the row as `open` and makes no transition: one `opened` event, `opened_count = 1` | two connections; the first holds the lock (B2 inside an open transaction) while the second's T4 blocks, then both commit |
| Two dequeuers reach a cooled breaker together | They serialize on the tenant row (reviewer decision 2); the second skips the tenant, or, once the first commits, sees `half_open` and does not pick the held jobs | many concurrent dequeuers on one cooled breaker; exactly one `half_open` event and one probe leased |
| An operator `close` between the pick and the probe claim | `CLAIM_PROBE_SQL` matches 0 rows; the try rolls back and excludes the tenant | DB: the close commits while the dequeue's transaction waits on the breaker row |
| The probe's worker is SIGKILLed before the commit intent | T6.1 requeues the job, and the breaker stays `half_open` on it. Only that job is dispatchable, it runs again as the probe, and its T4 decides | DB: a simulated expiry, then recovery, then dequeue. Real processes: see below |
| The probe's worker is SIGKILLed after Submit | T6.4 verifies the job (`already_done`), so it ends without its own T4. The sweep sees a probe that is no longer live: `probe_lost`, open again. The next probe decides | **real worker processes** (`src/worker/breakerProbe.db.test.ts`, the `slow` project): the D53 spawner with a 2 s cooldown. The oracle finds exactly 1 ledger row, and the events are `half_open → open (probe_lost) → half_open → closed` |
| The probe hits the crash cap (T6.2 `failed`, T6.6 `needs_human`) | not live, so `probe_lost` | DB |
| A straggler's T4 while the breaker is `open` or `half_open` | no transition | DB plus the property test |
| A sweep and the probe's own T4 at once | T4 wins (it holds the row). The sweep skips the row, or re-checks it and finds `closed` or `open` | DB: T4 holds the row lock while the sweep runs, then commits; no `probe_lost` event |
| An operator `close` while a probe runs | closed, and the probe's later T4 counts as a closed-state signal | DB |
| A fenced-out T4 (`lease_lost`) | no breaker write at all | DB |
| Clocks | every time is the database's `now()` (D22). No statement takes a timestamp parameter, and a test checks this, as `dequeue.db.test.ts` already does | unit test over the SQL constants |

## 7. Visibility, the demo and the chaos changes

**Metrics.** They are read from the database by the API's gauge reader, on its dedicated pool with
`statement_timeout`. A killed worker's counters die with it, but the table does not. One query is added next to
`BREAKER_STATE_SQL`:

| Metric | Type | Source |
| --- | --- | --- |
| `rote_breaker_state{capability, tenant}` | gauge (exists; gains `tenant`) | `breakers.state` |
| `rote_breaker_consecutive_failures{capability, tenant}` | gauge | `breakers.consecutive_failures` |
| `rote_breaker_rolling_confidence{capability, tenant}` | gauge (absent below `minSamples`) | `avg(unnest(recent_confidence))` |
| `rote_breaker_opens_total{capability, tenant}` | counter (monotonic in the database; `TRUNCATE` resets it, and `increase` handles resets) | `breakers.opened_count` |
| `rote_breaker_held_jobs{capability, tenant}` | gauge | queued jobs that `DISPATCHABLE_SQL` holds |

- `names.ts`: the four new names, each with its `brief` mapping. The `rote_breaker_state` help text loses "Always 0
  until Day 4", and its `brief` notes the added `tenant` label (reviewer decision 2).
- The gauge reader needs `minSamples` for the rolling-confidence gauge: the API reads `ROTE_BREAKER_MIN_SAMPLES` with
  the same parser as the workers.
- **Span events and attributes** (D69's allowlist is extended in `names.ts`):
  - `job.complete` gets the events `breaker.opened` and `breaker.closed`, and the attribute `breaker_transition`
    (for example `closed->open:consecutive_failures`);
  - `job.dequeue` gets the event `breaker.probe` and the attribute `breaker_probe`.
  - They are emitted after the commit, fire-and-forget (D63).
- **The dashboard** (the committed JSON, edited directly per decision 8):
  - "Breaker state" becomes a state timeline per (capability, tenant) (closed, half-open, open), and its "no
    breakers yet" text is removed.
  - New panels: "Breaker: consecutive failures and rolling confidence", with K and θ drawn as threshold lines;
    "Jobs held by an open breaker"; and "Breaker opens", `increase` over the range.
  - `observabilityConfig.test.ts` checks the new panels and that every query names a metric from `names.ts`.

**The mock bank:** `GET /control/ui-break/:mode?tenant=<id>`, where mode is `off`, `hard` or `drift`, scoped to one
tenant (reviewer decision 2; without `?tenant`, every tenant). It is cleared by the harness at the start and end, like
the other knobs.
- **`hard`:** the button that opens the transfer form (a safe step before Submit) is renamed, with a different
  visible text and accessible name. All of its strategies fail, so replay returns `failure` before anything
  irreversible. Nothing reaches the ledger, and `member-lookup` is unaffected.
- **`drift`:** a non-hostile tenant renders with tenant-c's hostile markup (links for buttons, no `<label for>`).
  Transfers still succeed, by their last strategies, at a low confidence. The exact numbers are measured by the
  browser test before the demo relies on them.

**`scripts/breaker-demo.ts`** (`npm run breaker-demo -- --mode hard|drift [--no-breaker] --out <dir>`). It runs the
Compose fleet with 4 workers and enqueues 200 `transfer` jobs and 40 `member-lookup` jobs, interleaved across the three
tenants. **The break is on tenant-b only**; tenants a and c are the control group.
- At t0 + 20 s it turns `ui-break` on for tenant-b.
- It keeps the break until one probe has failed, then turns it off (in `hard` mode, at about open + 75 s). No job can
  reach its third own failure this way.
- It drains until every job is settled, then runs the oracle.
- Every second it samples `breakers` and the count of active jobs per tenant.

**The judge** (`src/chaos/breakerJudge.ts`, pure, unit-tested) reads the run's rows and `breaker_events`. It does not
read logs. **Each item below fails the run if it does not hold:**
1. `(transfer, tenant-b)` first opens after at most K + (max_concurrent − 1) failed tenant-b `transfer` attempts.
   The extra max_concurrent − 1 are runs already in flight when it trips (the tenant cap bounds them). The exact count
   is reported.
2. While that breaker is open or half-open, every tenant-b `transfer` attempt that starts is that window's probe.
3. **The other tenants keep running:** tenant-a and tenant-c `transfer` jobs, and tenant-b `member-lookup` jobs,
   completed during the open windows: more than 0 each, with the counts reported. No other breaker opens.
4. After the break is turned off, the breaker closes (`probe_succeeded`), and every job settles.
5. The oracle passes: 0 duplicates, 0 lost, 0 mismatches.
6. 0 `failed` and 0 `needs_human` transfers. The breaker made them wait instead.
7. The per-tenant cap held. The maximum active count per tenant, over every sample, is at most `max_concurrent`. This
   is the fleet-level confirmation of the cap.

**The counterfactual** (`--no-breaker`, same schedule) is not judged against items 1–4 and 6. It records the failed
attempts and the `failed` jobs over the same break, for the contrast. The README line is planned as: "a broken locator
stopped after N failed attempts, against M failed jobs without the breaker", with both numbers linked.

**Chaos:**
- `summary.json` gains `breaker: { opens, events }`.
- **The `standard` family's judge adds a rule: 0 breaker opens** (reviewer decision 7). Kills and freezes are never
  capability signals, so an open there is a bug in `breakerSignalFor`.
- **The bank families expect the breaker** (reviewer decisions 3 and 7): the 30 s outage must open at least one
  breaker, and every breaker that opened must show `open`, then `half_open`, then `closed` in its events (a
  `probe_lost` or `probe_failed` reopen in between is allowed), and end `closed`. They still require `succeeded` only.
- The dashboard screenshot of the breaker panels is taken during the demo (`breaker-demo --screenshot`, reusing
  `observability-proof`'s Grafana capture), not during chaos.

## 8. Tests

| File | Kind | What |
| --- | --- | --- |
| `src/fleet/breaker.test.ts` | unit | every row of the section 4 tables; `breakerSignalFor` for every `JobOutcome` shape; the window keeps W; `minSamples`; the window is cleared on close; θ is the imported constant |
| `src/fleet/breaker.property.test.ts` | property (fast-check) | random sequences of signals (probe or straggler, success or failure, random confidence), claims, cooldown expiries, probe losses and operator closes. **Invariants:** `half_open` exactly when there is a probe; at most one probe; closed→open only on K consecutive failures or a mean below θ over at least `minSamples`; open never goes straight to closed except by the operator; stragglers never move an open or half-open breaker; `opened_count` equals the number of opens; every state change is exactly one event. **Liveness:** from open, once the cooldown has passed and a dispatchable job exists, the dequeue model claims a probe. Reached-path counts are printed (D60) |
| `src/fleet/breakerModelVsReal.db.test.ts` | model-vs-real (D39) | the same random command sequences run against the pure model and against Postgres (B1–B4, `CLAIM_PROBE_SQL`, the lost-probe sweep, the operator close). Time is moved by shifting `open_until` with a test-only UPDATE. After each command the rows and events must be equal, and so must `dispatchable` vs `DISPATCHABLE_SQL` for every job |
| `src/queue/dequeue.db.test.ts` (added) | DB | an open breaker's jobs are not leased; **per tenant:** the same capability's jobs of another tenant still are; **no starvation:** a tenant whose oldest jobs are held still leases its younger job of another capability; a tenant whose only due jobs are held is never claimed; cooled → exactly one probe, then nothing more of that (capability, tenant); the probe re-dequeued after a requeue; concurrent dequeuers on a cooled breaker (section 6); an operator close between pick and claim; no timestamp parameter |
| `src/worker/breaker.db.test.ts` | DB | T4's and T5's signals and transitions; the two-trippers race; stragglers; fenced-out T4 and T5; the lost-probe sweep (crash cap, verify `already_done`, a T4 with no signal); the sweep against T4; the operator close |
| `src/worker/breakerProbe.db.test.ts` | real processes (`slow`) | the probe's worker SIGKILLed after Submit (section 6), judged by the oracle |
| `src/worker/runJob` (`fleet.test.ts`, added) | browser | the confidence comes back with telemetry off, and equals the evidence log's; **each tenant's transfer confidence is pinned** (a, b, c: 1 after the tenant-c override); `ui-break` `hard` fails before Submit; `drift`'s confidence is below θ |
| `src/catalog/apiMetrics.db.test.ts` (changed) | DB | the four new gauges; the half-open fixture now has a probe job |
| `scripts/lib/observabilityConfig.test.ts` (changed) | unit | the breaker panels |
| `src/chaos/breakerJudge.test.ts` | unit | every rule in section 7, with a passing and a failing case each |
| `src/chaos/families.test.ts` (changed) | unit | the standard family fails on an open; a bank family fails with no open, with an open that never half-opened or closed, and with a breaker that ends open; it passes on open → half_open → closed, with a `probe_failed` reopen in between |

**Mutant 17**, `scripts/mutations/17-half-open-admits-any-job.patch`: `DISPATCHABLE_SQL`'s `b.probe_job_id <> q.id`
becomes `false`, so a half-open breaker lets every job through. It must turn red:
- `dequeue.db.test.ts` "cooled → exactly one probe";
- the model-vs-real test.

The check's target becomes 17/17.

## 9. Proof (fleet core: the full proof), saved in `evidence/step-14/`

- **Commit 1** (the pointers) gets `npm run test:fast`. **Every later code commit** gets `npm test`, in the second
  worktree, before it is committed.
- **At the end:**
  - `npm test` ×3 on the final commit, with the logs;
  - `npm run typecheck`, and `npx tsc -p tsconfig.json --noEmit` (the image's build config);
  - `check:links`;
  - `npm audit` (0; no new dependency).
- **The crash matrix** at 5 s / 2 s: 23/23. The breaker must not change one expected outcome.
- **The mutation check:** 17/17.
- **Chaos:**
  - one `standard` seed, 100 jobs, `--observability`: PASS, with 0 opens and the orphan check clean;
  - one `bank-fault-kills` seed: PASS, with its breakers opening, half-opening and closing (reviewer decision 7), 0
    duplicates, 0 lost, 0 failed.
- **The demo:** `--mode hard` (judge PASS, with a Grafana screenshot of the breaker panels taken while the tenant-b
  breaker is open), `--mode hard --no-breaker` (recorded), and `--mode drift` (judge PASS).
- Every Docker run ends with the stack stopped. No suite ever runs while a fleet is up.

## 10. Docs

| Entry | Content |
| --- | --- |
| **D74** | The breaker's state in Postgres. The pure machine (section 4), the signals table, and why `business_outcome` counts as a success. Why the confidence trigger uses the same score and θ as auto-promotion. Alternatives: computing it from `job_attempts` on the fly; an EWMA; a per-worker breaker |
| **D75** | The dequeue predicate and the probe claim. The no-starvation argument, the lock order, and D18's guarantee restated. Alternatives: an advisory lock; flipping to half-open in a timer; failing held jobs |
| **D76** | T4 records the signal in its own transaction; the lost-probe sweep; the operator close. Alternative: a separate transaction after T4 (a signal could be lost or double-counted) |
| **D77** | The tenant-c confidence finding and how it was resolved (open question 1, reviewer decision 1), and the breaker keyed per (capability, tenant) (decision 2) |
| D65 amendment | the always-on confidence observer (open question 4) |
| D18 note | the cap confirmed at fleet level (the demo's item 7) |
| D71 amendment | **13c decision 5:** an orphan under a `lease_lost` attempt stays unexplained and fails the run, by design. It is also documented in `FLEET_DESIGN.md`, "What is guaranteed" |

- `FLEET_DESIGN.md` gets a "Circuit breaker" section: one paragraph with the state table, linked to the demo's
  evidence. "There is no circuit breaker yet" is removed. The metric and panel tables are updated, and the cap
  paragraph links to its measured number.
- `OPERATING.md`: `breaker-demo`, `rote breaker`, and the `ROTE_BREAKER_*` settings.
- README Results: one line (section 7). REPO_NOTES: the Step 14 section.

## 11. Commits

1. `docs(code)`: the two stale README pointers (`test:fast`).
2. `feat(artifacts)`: the tenant-c overrides (`transfer`, `transfer-history-lookup`, `member-lookup`) and their
   re-approval, with the evidence script and the per-tenant confidence test (answer A; reviewer decision 1). **It
   lands before any worker records a signal.** (Swapped with 0010 by the reviewer's instruction: the pointers, then
   the override, then the breaker.)
3. `feat(db)`: 0010 and the schema tests.
4. `feat(fleet)`: `breaker.ts`, with its unit and property tests.
5. `feat(worker)`: the always-on confidence (D65 amendment).
6. `feat(queue)`: the dequeue predicate and the probe claim, with the dequeue DB tests and model-vs-real.
7. `feat(worker)`: T4's signal, the lost-probe sweep, the config, `breaker.db.test.ts` and `breakerProbe.db.test.ts`.
8. `feat(cli)`: `rote breaker status|close`.
9. `feat(telemetry)`: the API gauges, span events, `names.ts`, the dashboard and the config test.
10. `feat(mock-app)`: `/control/ui-break`.
11. `feat(chaos)`: the summary fields, the standard family's rule, `breaker-demo` and its judge.
12. `test(mutation)`: mutant 17.
13. `docs`: D74–D77, the amendments, `FLEET_DESIGN`, `OPERATING`, the README line, REPO_NOTES, and this plan's
    "Built".
14. `evidence(step-14)`.

## 12. Open questions for the reviewer

*All seven answered on 2026-12-12: see "Reviewer decisions" at the top. Kept as asked.*

1. **(Blocking) Tenant-c's confidence of 0 against the brief's rolling-confidence rule** (section 1).
   - **A (recommended):** a tenant-c override for `transfer` that ranks the strategies that resolve there first, and a
     re-approval for tenant-c. The brief's absolute rule then works as written. This is the job overrides exist for,
     and the per-tenant confidence test keeps it true. The cost: live tenant-c runs stop showing the fallback path.
     `evidence/replay-hostile-tenant` still shows it, as history.
   - **B:** keep tenant-c as it is, and make the trigger relative: a window per (capability, tenant), tripping when
     the mean falls a margin below that pair's own baseline. It needs more state, and a baseline that a capability
     broken from its first run never gets.
   - **C:** the confidence trigger is off in this step, and only K failures open the breaker. This departs from the
     brief.
2. **Per capability, or per (capability, tenant)?** The brief says per capability, and this plan builds that. But each
   bank has its own UI, and per capability has two real flaws in a multi-tenant fleet:
   - one bank's redesign stops every bank's transfers;
   - if only tenant-c breaks, tenants a and b's successes keep resetting the consecutive-failure count, so the breaker
     never opens while tenant-c's jobs burn their attempts.

   **Recommended: key by (capability, tenant).** The delta:
   - 0010 adds `tenant_id` to `breakers` (FK `tenants`), and the PK becomes `(capability_id, tenant_id)`;
   - the predicate and every statement match on both;
   - the metric label set becomes `{capability, tenant}`;
   - the demo is unchanged, because the mock bank's views are shared, so all three breakers open.
3. **A bank outage counts as failures.** The failures inside the 30 s outage open the breaker, and jobs then wait
   instead of using up attempts. `src/fleet/stateMachine.ts:282` already says "Longer outages are Day 4's circuit
   breaker". Alternative: exclude failures that match the outage recognizer, which leaves outages to the backoff alone.
4. **The confidence source:** an always-on `observe` (amends D65; recommended), the evidence log read back with
   `readRunConfidence()` (REPO_NOTES "disagrees" item 3, which D65's amendment chose to avoid in the job path), or an
   optional `confidence` on `ReplayResult` (a schema change).
5. **The numbers:** K = 5, cooldown 60 s, W = 10, `minSamples` = 5, θ = 0.8 (shared with auto-promotion). K = 5 with
   4 workers means at most 8 failed attempts before it holds.
6. **A probe that ends by a path other than its own T4** (for example, verified `already_done` after a kill) reopens
   the breaker (`probe_lost`) instead of closing it. This is conservative: one more cooldown.
7. **The standard chaos family now fails on any breaker open.** Is that the right strictness, or should an open only
   be reported?

## Built (2026-12-12/13)

| Commit | What | Proof before commit |
| --- | --- | --- |
| (`main`, `862cb67`) | baseline | — |
| `1867bf0`, `235b72f`, `904d431` | the 13c decisions, the roadmap and this plan, the reviewer decisions | (docs) |
| `0d16908` | 1: the two stale README pointers | `test:fast` |
| `ef68e00` | 2: the tenant overrides and their re-approval, the evidence script, the per-tenant confidence test | `npm test` |
| `2b974c1` | 3: `0010_breaker.sql` and the schema tests | `npm test` |
| `cc80a13` | 4: `breaker.ts`, its unit and property tests | `npm test` |
| `dbc0d84` | 5: the always-on confidence (D65 amendment) | `npm test` |
| `e0aa801` | 6: the dequeue predicate and probe claim, the dequeue tests, model-vs-real | `npm test` |
| `2da9ebd` | 7: T4/T5 signals, the lost-probe sweep, the config, `breaker.db.test.ts`, `breakerProbe.db.test.ts` | `npm test` |
| `4b020c6` | 8: `rote breaker status|close` | `npm test` |
| `422b508` | 9: gauges, span marks, dashboard panels, the config test | `npm test` |
| `d0e54fc` | 10: `/control/ui-break` | `npm test` |
| `a0c3ccc` | 11: chaos breaker rules, summary fields, `breaker-demo` and its judge | `npm test` |
| `c9cb5dd` | 12: mutant 17 | `test:fast`; the full run below before it was pushed |
| `667d497` | fix: the state timeline's value mappings read closed / half-open / open | `test:fast`; the full run below before it was pushed |
| (docs commit) | D74–D77, the amendments, the D18 note, `FLEET_DESIGN`, `OPERATING`, README, REPO_NOTES, this section | `check:links` |
| (evidence) | `evidence/step-14/` | — |
| (fix commit) | D78: the `bank-port` vitest project and its guard | `npm test` once (reviewer's proof level) |

**CI caught a race on PR #9's first run:** `breakerProbe.db.test.ts` and `crashSubmit.db.test.ts` both start the mock
bank on :4100 and overlapped in the shared slow pool ("port 4100 is in use"); the laptop's four runs never ordered
them together. Fixed by D78 (reviewer option A).

Commits 2–11 were tested in the second worktree before each commit, as section 9 says. Those per-commit logs were not
kept as files, so their counts are not quoted here. The runs below were kept, all on `667d497`:
- `npm test`: 91 files, 974/974, once before the push (`npm-test-667d497-prepush.txt`) and ×3 at the end
  (`npm-test-final-{1,2,3}.txt`). No flake.
- `typecheck`, `tsc -p tsconfig.json --noEmit`, `check:links`, `npm audit` (0): `static-checks.txt`.
- The crash matrix at 5 s / 2 s: 23/23. The mutation check: 17/17.
- Chaos: `standard` seed 14, 100 jobs, `--observability`: PASS, 0 opens, 15 orphan spans all explained.
  `bank-fault-kills` seed 14: PASS, all three `transfer` breakers open → half_open → closed, 100/100 succeeded.
- The demo: `hard` PASS (5 failed attempts to the first open, 6 in all, 0 failed jobs, with the Grafana screenshot);
  `hard --no-breaker --break-for 74s` recorded (75 failed attempts, 16 failed jobs); `drift` PASS (opened on
  `low_confidence`, rolling 0.783, 0 failed attempts).

**Off-plan:**
- **The span marks are on `job.attempt`, not `job.complete`** (D69 amendment): a requeue and T5 emit no
  `job.complete`, and those are the writes that open a breaker. The transition is written `from-to:reason`, because
  attribute strings allow only `[A-Za-z0-9_.:-]`.
- **Tenant-b's `member-lookup` also got an override** (it scored 0.667), so every (capability, tenant) scores 1 (D77).
- **`breaker_events.note`**, for the operator's reason, was added to 0010 before it was ever applied (D74).
- **`drift` changes only the transfer pages,** so tenant-b's `member-lookup` stays a control in the judge.
- **The model-vs-real test resets with `DELETE`** (D74, "Also decided while building").
- **The reviewer's D59 question** (a probe can never loop forever): already true, recorded in D76 with its three
  bounds. No code change.
- **`667d497`**: the first demo's screenshot labelled the state timeline's bands "< 1" and "2+" (with colour mode
  "thresholds", Grafana rebuilds the mappings from the thresholds). Colour mode "fixed" keeps the value mappings, and
  the config test now requires the three state texts. The committed hard-mode evidence is the rerun on `667d497`.
