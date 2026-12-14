# Fleet design

How rote runs approved capabilities on a fleet of workers, and why a transfer survives any worker dying at any
moment. This is the depth document. The [README](../README.md) has the summary and the results. Each choice below
has a full entry, with the alternatives that were rejected, in [DECISIONS.md](DECISIONS.md).

## The problem

A transfer is one click on the bank's **Submit** button, and the bank's form has no idempotency key. Workers run
that click, and a worker can be killed (`SIGKILL`, out of memory) or frozen (`docker pause`) at any point. The bank
cannot tell a retry from a second transfer, and it has no API to ask what happened.

The fleet must still deliver: **every job ends, and no transfer happens twice.** When it cannot know whether a click
went through, it finds out from the bank. It never guesses, and it never stays silent.

Steps before the click (navigate, log in, fill the form) are safe to repeat. The click is the only step that needs
care, so the design wraps exactly that step.

## Architecture

```mermaid
flowchart LR
    client(["Client"]) -->|"POST invoke + Idempotency-Key"| api["API"]
    api -->|"enqueue"| pg[("Postgres<br/>jobs, leases, intents")]
    workers["Workers<br/>one Chromium each"] -->|"SKIP LOCKED dequeue,<br/>heartbeat, fenced writes"| pg
    workers -->|"the UI only"| bank["Mock bank web UI"]
    oracle["Ledger oracle"] -.->|"reads the ledger"| bank
```

- **Postgres is the single source of truth** for jobs, leases, attempts, verifications and the commit intent.
  Workers hold nothing that matters if they die.
- **Workers** are Docker Compose replicas of one image. Each runs one Chromium and one job at a time, in a fresh
  browser context per job. A worker reaches the bank only through its UI, the way it would reach a real one.
- **The mock bank** is exactly one container. Its ledger is in-process memory, so that one process is the source of
  truth for "did the money move". Workers never read the ledger, because a real bank would not let them. Only the
  test harnesses do.
- **The API** enqueues and reports jobs. The same image also runs the bank and the API.
- **Credentials are never stored.** A job holds its business parameters only. The worker injects each tenant's
  bank credentials from its environment at run time, and redacts them from every stored error and log line.
- **Only approved capabilities run.** The API checks the capability's approval (bound to its version and content)
  at enqueue, and the worker checks it again at run time. A client can never pass an approval in.

## The queue

**Why Postgres and `SKIP LOCKED`, not Redis or a queue library.** The lease check and the commit intent must be
atomic: "this worker still holds the job with this token, so mark it `committing`" is one statement. With Redis
that would span two systems. `SELECT … FOR UPDATE SKIP LOCKED` lets many workers dequeue at once without waiting
on each other's locked rows. A queue library would hide the lease and fencing rules this design depends on, so the
SQL is written by hand, with plain forward-only migrations.

- **Enqueue is idempotent per tenant.** One `INSERT … ON CONFLICT (tenant_id, idempotency_key) DO UPDATE …
  RETURNING`. The same key and request returns the same job (200). The same key with a different request is a 409.
- **A per-tenant concurrency cap** (2 by default). Legacy back offices cannot take much load. The dequeue recounts
  a tenant's active jobs under a row lock on that tenant, in the same transaction as the pick, so two workers can
  never both take the last slot. Jobs over the cap stay queued; nothing fails.
- **States are text with a `CHECK`.** `queued`, `running`, `committing`, `verifying` are active;
  `succeeded`, `failed`, `business_outcome`, `needs_human` are terminal.

### The async API

```
POST /capabilities/transfer/invoke?mode=async     Idempotency-Key: order-42
{"tenant":"tenant-a","params":{"memberId":"10001","toMemberId":"10002","amount":"1.00"}}
→ 201 {"jobId":…,"state":"queued","memoKey":"rote-<jobId>","links":{"self":"/jobs/<jobId>?tenant=tenant-a"}}

GET /jobs/<jobId>?tenant=tenant-a
```

- The body is `tenant` and `params` only. The transfer's memo is the job's `memoKey`, written by the worker.
  Run-time approvals are never taken from a client (400). A capability not approved for its current version and
  content is a 422.
- **`?tenant=` is not authentication.** It only stops one tenant from reading another's job by id (another tenant's
  job is a 404, the same as a missing one). Every port is bound to 127.0.0.1. The synchronous
  `POST /capabilities/:id/invoke` is unchanged.

## Leases, heartbeats and fencing tokens

**Why.** A dead worker's job must be taken over, and a worker that only *looks* dead (frozen, or cut off from the
database) must not be able to write over the one that took over.

- **A lease on the database clock.** Dequeue sets `lease_owner` and `lease_expires_at = now() + 30 s`. Every
  comparison uses Postgres's `now()`, never a worker's clock, so "expired" means the same thing to everyone.
- **A heartbeat every 10 s** extends the lease, but only a lease that is still alive. An expired lease is never
  revived, even if nobody has recovered it yet: it belongs to recovery from that moment. The worker refuses to start
  unless `heartbeat × 2 < lease`, so one missed beat never loses a lease by itself.
- **A lost lease aborts the run.** When the heartbeat matches 0 rows, the worker closes the browser context at once
  and writes nothing to the job. Closing the context while a frozen worker's next action is most likely still
  pending is the cheapest protection the zombie case has.
- **A fencing token.** Every lease and every state transition bumps the job's `fencing_token`, and every write a
  worker makes (`WHERE id = … AND fencing_token = …`) is fenced on it. A worker that lost its job matches nothing.
  Because every transition bumps it, the token alone says whether a holder is current.

## The commit intent

**Why.** A job may be retried blindly only if it died before its intent was saved. That needs the intent to be
durable *before* the click, and exactly as fenced as the lease.

Right before Submit, in one transaction, the worker sets `state = 'committing'` and `commit_intent_at = now()`,
fenced on its token and on a live lease. **Only a committed intent lets the click happen.** If the update matches
0 rows, the click is never made. If the commit's own result is unknown, the attempt is treated as "may have
committed" even though no click went out: the safe side.

After the intent, the job can end only through a verify (below) or a confirmed completion. Not even a buggy caller
can requeue or fail a job past its intent: the SQL guard and the pure state machine both forbid it.

## Recovery

**Why in every worker, not a separate reaper.** A dead reaper silently stops recovery for everyone. When every
worker recovers a little before each dequeue, recovery is exactly as available as the fleet itself, and a dead
worker's job holds its tenant slot for at most one poll past its lease.

Before each dequeue, a worker claims up to 10 expired leases, each in its own transaction (`FOR UPDATE SKIP LOCKED`
again, so recoverers do not queue behind each other). Each expired lease is a worker **death**, and the state it
was left in decides:

| Left in | Action |
| --- | --- |
| `running`, no intent | Back to `queued`, at once. It uses none of the job's attempts |
| `committing` (the intent exists) | Claimed into `verifying`; this worker verifies it now |
| `verifying` (a verifier died) | Re-claimed; the verify starts over |
| `verifying`, deferred (the bank was down) | Resumed when the deferral expires |
| any, at the crash cap | `failed` if there was no intent (nothing irreversible happened); `needs_human` / `crash_limit` if there was |

## Verify, settle and defer

**Why verify through the UI.** After an intent, the queue cannot know whether the click landed; only the bank can.
The bank's own transfer history, searched by the memo key the job wrote, is the only witness. A real bank has a
history page too, so this is the same capability machinery rote uses for everything else: `transfer-history-lookup`
is an approved, read-only artifact.

The procedure:
1. **Look up** the job's `memoKey` in the history. A transient failure gets one retry.
2. If it counted 0, **wait the settle period** (`ROTE_VERIFY_SETTLE_MS`, default 5 s) and look again.
3. **Decide** with one pure function, one row per case:

| What the two looks saw | Decision |
| --- | --- |
| `[1]` or `[0, 1]` | The transfer happened: `succeeded` / `already_done`, with the reference the history shows |
| `[0, 0]`, attempts left | It did not: back to `queued` and resubmitted. **The only retry after an intent** |
| `[0, 0]`, no attempts left | `failed` |
| `[0, 0]` after the bank refused on its confirmation page | The refusal stands: `business_outcome`, never retried |
| 2 or more matches | `needs_human` / `ambiguous` |
| a page that loads but cannot be read | `needs_human` / `unreadable` |
| the bank unavailable | **Deferred**: see below |

Usually the verifier is the worker whose own run may have committed (its Submit reply was lost, or it threw after
the intent). It verifies at once under a fresh lease, so a lost reply costs seconds, not a lease. Otherwise it is
whichever worker recovered the expired job.

**Why two looks, and the settle period.** A history that lags the ledger reads 0 for a transfer that happened, and
that 0 would resubmit it. The settle period must exceed the bank's longest history delay. That is a property of each
bank, so it is a deployment setting, and the fleet cannot check it by itself. The
[lag scenarios](../evidence/proof/settle-vs-history-lag/summary.md) show both sides: a lag inside the settle period is
rescued as `[0, 1]`, and a lag beyond it gives `[0, 0]` and a duplicate, which the reconcile pass then flags.

**Why defer instead of escalating on an outage.** For a legacy back office an outage is the expected failure. A
deferral costs nothing in safety: no decision is made without a readable history. The job stays `verifying` with its
token bumped (so the deferring worker holds nothing) and a lease set to the backoff (5 s, doubling, capped at 60 s).
When it expires, any worker resumes the verify. After 10 minutes of deferral (`ROTE_VERIFY_DEFER_BUDGET_SECONDS`) it
escalates as `needs_human` / `verify_unavailable`. In the [30 s outage run](../evidence/proof/verify-bank-outage-30s/summary.md)
every verify deferred and was decided after the bank came back; none escalated.

## Two budgets: attempts and crashes

**Why two.** A job's own failures and a worker's death are different evidence. Counting kills against attempts
failed healthy jobs under chaos: in a [bank-outage run with kills](../evidence/proof/bank-fault-kills-seed-41379566/README.md),
2 jobs failed because kills had used up the attempts meant for the outage. The
[same seed with two budgets](../evidence/proof/bank-fault-kills-seed-41379566-after-fix/check.txt) passed 100/100.

- **Attempts (3)** are the job's own failures. A requeue after one backs off: 10 s × 3^(attempt − 1), jittered,
  capped at 120 s, so a 30 s bank outage fails no job.
- **Crashes (5)** are every worker death on the job: before the intent, mid-verify, anywhere. A death before the
  intent requeues the job at once and uses no attempt. The death that reaches the cap ends the job, so a poison job
  (one that kills every worker that runs it) ends visibly instead of looping.

**What the cap costs.** Bad luck alone can reach it. In the 10,000-job chaos batch,
[one job](../evidence/proof/chaos-20-seeds/README.md) had its worker killed right after the intent and then four
verifiers in a row killed by the schedule. It went to `needs_human` / `crash_limit` with no ledger row: the transfer
had not happened, but a person had to be asked. The fleet cannot tell that job from a real poison job.
`npm run jobs -- reverify <jobId>` hands such a job back to verify.

## The circuit breaker

**Why.** When a bank changes a page, every transfer for that bank fails the same way. Without a breaker, each job
burns its three attempts and fails, one after another, for as long as the page stays broken. The breaker stops that
after a few failures, holds the rest, and tries one job at a time until the page works again. There is one breaker per
(capability, bank), so a broken page at one bank never stops another bank's work, nor another capability at the same
bank.

| From | What happens | To |
| --- | --- | --- |
| closed | 5 failures in a row, or the rolling confidence of the last 10 successful runs below 0.8 (once there are 5) | open |
| open | 60 s pass and a worker picks one of its jobs: that job is the probe | half-open |
| half-open | the probe succeeds at confidence 0.8 or above | closed |
| half-open | the probe fails, succeeds below 0.8, or ends some other way (recovered, crash cap) | open, another 60 s |
| any | `npm run breaker -- close <capability> --tenant <bank> --reason <text>` | closed |

- **What counts.** A success or a business outcome ("no such member" is the capability working) is a success, with
  the run's confidence. A replay failure, and an error after Submit, are failures: the bank is unhealthy, so a bank
  outage opens the breaker too, and its jobs wait instead of using their attempts. A worker's death, a lost lease or
  a safety escalation is never a signal: they say nothing about the page.
- **The same bar as promotion.** The confidence is rote's own score, the one auto-promotion uses, with the same
  threshold: a capability is promoted by three runs at 0.8 or above, and its breaker opens when its recent runs
  average below 0.8. A page that still works by its last-resort strategy is the earliest warning.
- **Held jobs cost nothing.** They stay queued, take no slot of the bank's cap and use no attempt. The dequeue skips
  them, so the same bank's other capabilities keep running in order, and a bank whose only due work is held is
  never claimed in vain. When the breaker closes, the backlog drains at the cap's pace.
- **In the database, decided by one pure function.** Every worker reads the same row, a restarted worker forgets
  nothing, and every change is logged with its reason in `breaker_events`. The signal is recorded in the same
  transaction as the job's completion, so the two never disagree after a crash. A property test and a model-vs-real
  test check the machine against Postgres.
- **Measured.** 4 workers, 200 transfers and 40 member lookups over the three banks, and bank b's Transfer button
  renamed for 74 s ([demo](../evidence/proof/breaker/demo-hard/check.txt)). The breaker opened after 5 failed
  attempts and held the rest: 6 failed attempts in all, **0 failed jobs**, and banks a and c kept completing (59 and 58
  transfers while it was open). The same break without the breaker
  ([counterfactual](../evidence/proof/breaker/demo-hard-no-breaker/check.txt)): **75 failed attempts and 16 failed
  jobs**. A page that still works by its last-resort strategies
  ([drift](../evidence/proof/breaker/demo-drift/check.txt), confidence 0.5 a run) opened it on the rolling
  confidence alone (0.783), with 0 failed attempts. In every run the ledger oracle found 0 duplicates and 0 lost jobs,
  and the cap held at 2 per bank. In chaos, the standard family opened no breaker, and a 30 s bank outage opened all
  three `transfer` breakers, which half-opened and closed when it ended
  ([standard](../evidence/proof/breaker/chaos-standard-seed-14/check.txt),
  [bank fault](../evidence/proof/breaker/chaos-bank-fault-kills-seed-14/check.txt)).

## The reconcile pass

**The one window no client can close.** A worker frozen after its intent, past its lease plus the settle period, can
wake and click *after* another worker verified `[0, 0]` and resubmitted. The bank has no lease to check, so nothing
on the client side can stop that click. The design makes it loud instead.

- **The pass.** Every terminal job that a verify once read as `[0, 0]` (the only kind a late click can land on) is
  re-read once, lease + settle + margin after it ended (60 s by default). The count must match what the job says:
  1 row for `succeeded`, 0 for `failed` or `business_outcome`. Anything else moves the job to `needs_human` /
  `duplicate_suspected` or `unrecorded_commit_suspected`, with a metric and an error-level log line.
- **The end-of-day batch.** `npm run reconcile -- --since 24h` re-reads the whole window, whatever the pass did. It
  catches a zombie frozen longer than the pass's delay.
- **A reconciler's deaths are counted apart** from the job's crash budget. After 5, the pass abandons that job's
  reconcile: the job keeps its state, gets `reconcile: "abandoned"`, and is counted. The end-of-day batch still
  covers it.
- **Measured.** The [zombie-window run](../evidence/proof/zombie-window-limit/summary.md) stages exactly this: the duplicate
  happens (2 ledger rows), and the pass flags it as `duplicate_suspected`.

## The full state machine

Every decision is a pure function in [`src/fleet/stateMachine.ts`](../src/fleet/stateMachine.ts); the SQL executes it
and repeats its guards. The labels (T3, T6.4, …) are the transition names used in the code and the logs.

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running: dequeue, lease, token + 1
    running --> queued: T4 failed before the intent, or T6.1 crash
    running --> failed: T4 attempts used up, or T6.2 crash cap before the intent
    running --> succeeded: T4
    running --> business_outcome: T4 the bank refused
    running --> committing: T3 commit intent, then Submit
    running --> verifying: T5 the run may have committed
    committing --> succeeded: T4 confirmed
    committing --> verifying: T5, or T6.4 lease expired
    verifying --> verifying: T8 defer, T6.7 resume, T6.5 re-claim
    verifying --> succeeded: T7 found, already_done
    verifying --> queued: T7 absent twice, resubmitted
    verifying --> failed: T7 absent twice, attempts used up
    verifying --> business_outcome: T7 absent twice, the refusal stands
    verifying --> needs_human: T7 ambiguous, unreadable or unavailable, or T6.6 crash cap
    committing --> needs_human: T6.6 crash cap after the intent
    succeeded --> needs_human: R2 reconcile finds 2+ rows
    failed --> needs_human: R2 reconcile finds 1+ rows
    business_outcome --> needs_human: R2 reconcile finds 1+ rows
    needs_human --> verifying: rote jobs reverify
```

## How correctness is tested

Correctness is judged only by the mock bank's ledger, matched to jobs by `memoKey`. One module, the **ledger
oracle**, gives every verdict for every harness:

| Verdict | Meaning |
| --- | --- |
| DUPLICATE | 2 or more ledger rows for one job, whatever its state |
| MISSING_COMMIT | `succeeded`, but no row |
| UNRECORDED_COMMIT | `failed` or `business_outcome`, but a row |
| MISMATCH | the wrong reference or tenant on the row |
| LOST | not terminal after the drain |
| ORPHAN | a row no job owns |

`needs_human` jobs may have 0 or 1 row and are listed. A report ends `RESULT: PASS` or `RESULT: FAIL`.

- **Property tests** drive a pure model of the `jobs` table with crashing, freezing workers and a lagging, failing
  bank: 10,000 random sequences per property ([`stateMachine.property.test.ts`](../src/fleet/stateMachine.property.test.ts)).
  They print how often each path was reached, so a path they never exercise shows up in every test log.
- **Model vs real.** The same random commands run against the real SQL, and every row is compared after every
  command ([`modelVsReal.db.test.ts`](../src/fleet/modelVsReal.db.test.ts)).
- **Crash before and after Submit** run in `npm test` and CI with real worker processes and a real `SIGKILL`.
- **The crash-point matrix** kills a worker at each of 16 boundaries of a transfer, plus 7 scenarios where the
  recovering worker is killed too; each scenario gets a fresh schema, one job, and the oracle.
- **Chaos** runs the Compose fleet with seeded kills, a 45 s freeze and, in its bank-fault families, a 30 s outage
  and 60 s of slowness. The seed fixes the schedule, not the interleaving.
- **The mutation check** plants known bugs one at a time and requires each to turn its named tests red.

Results, each with its evidence, are in the [README](../README.md#results) and the [evidence index](../evidence/README.md).

## What is guaranteed, and what is not

The property tests state the guarantees:
- **No blind retry after the intent.** Every requeue past an intent went through a verify that looked twice and saw 0.
- **No duplicate**, unless a worker clicked with a lease that was no longer valid, or the bank's history lagged
  more than the settle period. Both conditions are shown to be necessary.
- **No lost job.** After the faults stop, every job reaches a terminal state and is settled.
- **Budgets hold.** A job is never failed or escalated by fewer than 5 worker deaths, never failed by fewer than 3 of
  its own failures, and never failed past its intent.
- **No duplicate or unrecorded commit stays silent** after the reconcile pass, unless the row appeared after the pass
  read the history or the pass abandoned the job, and **none at all** after the end-of-day batch.
- **A reconciler's deaths never touch the job's crash budget**, and the pass abandons a reconcile only after 5.

Not guaranteed:
- **Exactly-once against a zombie.** The window above is detected, not closed.
- **A settle period shorter than the history lag** can resubmit a transfer that happened. The reconcile pass flags
  it; it does not prevent it.
- **The verify lookup reads only the first match's reference.** A `duplicate_suspected` job carries the count and the
  first reference; the second is in the reconcile's screenshot and the ledger. *Follow-up, not built:* a new version
  of the `transfer-history-lookup` capability that reads every match's reference, so the job itself names each
  duplicate. It changes what the job records, not what is detected: the count already flags the duplicate.
- **Outages longer than the backoff schedule** (about 32 s across the attempts) could fail jobs before an intent
  without the [circuit breaker](#the-circuit-breaker). With it, an outage opens the breaker after 5 failures, and the
  remaining jobs wait for a successful probe instead of using their attempts. Jobs already running when it opens can
  still fail.
- **A worker whose lease was lost while it ran leaves orphan spans**, and the chaos run fails on them. The worker
  emits its attempt span under a fresh id, so the spans it already exported have no parent, and nothing explains
  them. That is intended: a lost lease is the zombie path, and it must be loud, not explained away.

## How fast it goes: the load test

**What was measured.** 200 transfers per run with nothing broken: no kills, no pauses, no bank faults, and the
telemetry stack off. The per-bank cap was raised from 2 to 8, so it could not bind. 3 runs each at 1, 2, 4, 6 and 8
workers, interleaved in passes, after one discarded warm-up. The machine is one laptop: an i5-1135G7 with 4 cores
and 8 threads and 7,835 MiB of RAM, with Docker given all 8 logical CPUs and 3,920 MiB
([environment.json](../evidence/proof/load-test/environment.json)). Every run ended with the ledger
oracle. All 16 passed: 0 duplicates and 0 lost over 3,040 transfers, no OOM, and no breaker opened
([summary](../evidence/proof/load-test/summary.md), [how to run it](OPERATING.md)).

![Throughput against workers: the measured median flattens near 80 jobs/min from 4 workers on, far below the ideal line](../evidence/proof/load-test/throughput.svg)

| Workers | Jobs/min, median (min–max) | Speed-up (ideal) | p50 job | VM CPU busy | CPU per worker | VM CPU-seconds per job |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 33.4 (24.3–34.3) | 1.00× (1×) | 1.7 s | 22 % | 123 % | 3.16 |
| 2 | 56.3 (49.4–57.8) | 1.68× (2×) | 2.0 s | 38 % | 127 % | 3.27 |
| 4 | 74.7 (61.4–92.6) | 2.24× (4×) | 3.1 s | 65 % | 116 % | 4.15 |
| 6 | 77.4 (73.2–97.1) | 2.32× (6×) | 4.4 s | 77 % | 95 % | 4.80 |
| 8 | 79.2 (76.2–95.3) | 2.37× (8×) | 5.5 s | 86 % | 77 % | 5.31 |

All figures are medians over 3 runs, from [summary.md](../evidence/proof/load-test/summary.md). CPU is `docker stats`, where
100 % is one CPU.

**Where it stops growing: past 4 workers.** 2 → 4 workers adds 33 %, 4 → 6 adds 4 % and 6 → 8 adds 2 %.

**Why: the laptop runs out of CPU.** One worker's Chromium uses about 1.2 CPUs. The host's 8 logical CPUs are 4
physical cores ([cpu-topology.txt](../evidence/proof/load-test/cpu-topology.txt)). So 4 workers already ask for more than 4
cores. From there:
- **The CPUs fill up.** The VM is 86 % busy at 8 workers, and the whole host 93 %.
- **Each worker gets less CPU.** It falls from about 120 % to 77 %.
- **Each job takes longer.** p50 goes from 3.1 s at 4 workers to 5.5 s at 8. Twice the workers, each taking about
  twice as long, give the same throughput.
- **The same job costs more CPU time:** 3.2 → 5.3 CPU-seconds from 1 to 8 workers. Each CPU-second does less when
  processes share cores and hyperthreads.

**What it is not**, at 8 workers:

| Suspect | Measured | Verdict |
| --- | --- | --- |
| Browser memory | 230 MiB peak per worker (limit 700 MiB); the VM keeps ≥ 1,060 MiB available; no OOM | not the limit |
| The mock bank (one Node process) | 16 % of one core on average, 70 % at peak | **not the bottleneck** |
| Postgres | 11 % of one core | not the limit |
| The API | 18 % of one core | not the limit |
| The dequeue (`SKIP LOCKED`, the hot-tenant case) | 28 ms p50 between a worker's jobs, about 0.5 % of a job | costs nothing measurable |
| The per-bank cap | raised to 8 for the test | could not bind |

**The spread, and a drift.** The first pass ran faster than the other two at 4, 6 and 8 workers: about 95 jobs/min
against about 75. Its jobs also cost less CPU time: 3.2–4.3 CPU-seconds against 4.2–5.4 later in the hour. The same
work costing up to 60 % more CPU time later on is likely thermal throttling, not measured: the processor's clock was
not recorded.
- The interleaved order puts one fast first-pass run in each worker count. The medians are the later passes, which
  is what the machine sustains.
- The [run-by-run table](../evidence/proof/load-test/summary.md#every-run-in-the-order-it-ran) shows it.
- In every pass the curve is flat beyond 4–6 workers.

**What it means.**
- On this laptop, **4 workers is the operating point**. 6 and 8 run correctly, with 0 duplicates and 0 lost, but
  they add about 6 % throughput for nearly twice the job time.
- The fleet's own parts (the queue, Postgres, the bank, the API) use a small share of one core each. More
  throughput needs more CPU for browsers, which means more cores or more machines (below).

## Beyond one machine

A design only: nothing here is built or measured. Multiple machines, Kubernetes and autoscaling stay out of scope.
The [load test](#how-fast-it-goes-the-load-test) shows why more machines would be the next step: one 4-core laptop
runs out of CPU for browsers at 4 workers, while Postgres and the bank stay far from their limits.

**What already carries over.** Postgres is the only coordinator. Workers share nothing else, so any host that
reaches Postgres and the bank can run one. `SKIP LOCKED` dequeue and recovery work the same from many hosts. Leases
and fencing are judged on the database clock, so clock skew between machines changes nothing. The per-tenant cap is
enforced inside the dequeue transaction, so it holds fleet-wide however many machines dequeue (measured on one
machine with 4 workers: at most 2 active per bank over 212 one-second samples,
[breaker demo](../evidence/proof/breaker/demo-hard/check.txt), item 7). The trace id lives on
the job row, so a trace already spans workers.

**What would change.**
- **Worker identity.** A worker names itself `<hostname>-<pid>-<random>` (or `ROTE_WORKER_ID`). Correctness rests on
  the fencing token, not the name, but operators and the chaos attribution map a lease owner to a container by its
  hostname. Across machines the id needs the machine in it, and unique ids per host.
- **Postgres becomes the single point of failure.** A shared, managed Postgres needs a failover that never loses a
  committed intent. A promoted asynchronous replica could forget an intent whose click already happened. So either
  replicate synchronously, or treat every active job after a failover as "may have committed" and verify it.
- **The bank's capacity per tenant.** The cap still counts every machine's jobs. But a real back office may also
  limit sessions per user, or requests per source address, across hosts. Credentials would come from a secret
  store, not each host's `.env`.
- **Telemetry collection.** Prometheus would find workers by service discovery instead of Compose DNS, and each host
  would send spans to a collector rather than straight to Jaeger.
- **Supervision.** The chaos harness is today's supervisor. A real one would restart dead workers; the lease still
  bounds how long a dead worker's job waits.

**Still not guaranteed.** A network partition looks like a frozen worker: the same zombie window, caught the same
way by the reconcile pass.

## Reading a job's state

- **`settled`.** `GET /jobs/:id` returns `settled: true` once the job is terminal and no automatic reconcile is still
  to run. A `succeeded`, `failed` or `business_outcome` job that is not yet settled can still move to `needs_human`.
  Treat a state as final only when `settled` is true.
- **`reconcile`** says which kind of settled: `none` (never needed), `pending`, `reconciled` (the history agreed),
  `flagged` (moved to `needs_human`), or `abandoned` (no automatic check will run again; the end-of-day batch still
  can). The job also shows `notBefore`, `crashes`, `leaseCrashes`, `maxCrashes`, `reconcileCrashes` and
  `reconcileAbandonedAt`.
- **`needs_human` says why** in `outcome`: `ambiguous`, `unreadable`, `verify_unavailable`, `crash_limit`,
  `duplicate_suspected`, `unrecorded_commit_suspected`, `reconcile_unreadable` (`verify_exhausted` on jobs escalated
  under the older per-verify cap).

## Telemetry

**The rule above all others: telemetry never changes behaviour.** With the collector down, hanging or absent, jobs,
timings and results are the same.

- **One seam.** [`src/telemetry/`](../src/telemetry/) is the only code that imports `@opentelemetry/*`. It is wired by
  hand, with no auto-instrumentation and nothing global.
- **Calls never wait and never throw.** An exporter that throws, hangs, or rejects costs one rate-limited
  `telemetry: degraded` warning and a count in `rote_telemetry_errors_total`.
- **Spans are exported in batches from a bounded queue** (2048), which drops when full and counts the drop.
- **Metrics are pulled**, so a Prometheus that is down changes nothing. Telemetry is off unless configured, and the
  flush at exit is capped at 2 s, inside the shutdown grace.
- **The equivalence test** runs the same scenarios (success, business outcome, a lost lease, a deferred verify, and
  a crash before and after Submit in worker processes) with telemetry off, to an in-memory exporter, to a closed
  port, and to a server that accepts and never answers. The end states must be identical, and each run must finish
  within 1.5 × the off run's time + 3 s (+ 5 s for the worker-process crashes).

**One trace per job, across workers.** The API's enqueue span is the root, and its trace id is stored on the job
row, so every worker that touches the job joins the same trace. When a worker dies holding an attempt, the worker
that recovers it emits the dead attempt's span under its deterministic id (`synthesized = true`), so the dead
worker's exported spans still have their parent.

**Every worker span carries `replica`**, the container's hostname, set by the process itself; no caller can set or
overwrite it. The worker id changes when a process restarts, the replica does not, so a trace tells "another process on
the same replica" from "another replica". A span a recovery synthesizes for a dead worker describes that worker, so
its `replica` is the dead worker's, read from the worker id (none when `ROTE_WORKER_ID` gave it another shape). The
recovering worker's own replica is `emitted_by_replica`.

| Setting | Where | What it does |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | worker, API | Spans go to `<endpoint>/v1/traces` (OTLP/HTTP). Compose: `http://jaeger:4318` |
| `ROTE_METRICS_PORT`, `ROTE_METRICS_HOST` | worker | `/metrics`. Compose: 9464 on 0.0.0.0. A port that cannot be bound is one warning |
| `catalog serve --queue --metrics` | API | `/metrics` on the API's port; the DB gauges use their own 1-connection pool with a 1 s statement timeout |
| `OTEL_SERVICE_NAME` | both | `rote-worker` / `rote-api`. The worker id is `service.instance.id` |

**Metrics.** Every name has the `rote_` prefix.

| Metric | Type | Emitted by |
| --- | --- | --- |
| `rote_jobs_completed_total{outcome}` | counter | worker, at every terminal write |
| `rote_job_duration_seconds` | histogram | worker: `created_at` to the terminal write |
| `rote_job_retries_total` | counter | worker: a requeue after a failure or a crash |
| `rote_recoveries_total{result, kind}` | counter | worker: `result` is `already_done`, `resubmitted` or `escalated`; `kind` is `own_verify` or `recovered` |
| `rote_queue_depth{tenant}` | gauge | API, per scrape |
| `rote_workers_alive` | recording rule | Prometheus: `sum(up{job="worker"})` |
| `rote_browser_contexts_in_use` | gauge | worker |
| `rote_breaker_state{capability, tenant}` | gauge | API: 0 closed, 1 half-open, 2 open |
| `rote_breaker_consecutive_failures{capability, tenant}` | gauge | API |
| `rote_breaker_rolling_confidence{capability, tenant}` | gauge | API; absent until the window holds 5 runs |
| `rote_breaker_opens_total{capability, tenant}` | counter | API, from the database (it survives worker deaths) |
| `rote_breaker_held_jobs{capability, tenant}` | gauge | API: queued jobs the breaker is holding |
| `rote_worker_crashes_total{kind}` | counter | the worker that recovered the job: `before_intent`, `committing`, `verifier`, `reconciler` |
| `rote_jobs_crashes_sum` | gauge | API: the crash budget in use |
| `rote_screenshot_retries_total` | counter | worker |
| `rote_duplicates_detected_total`, `rote_illegal_transitions_total`, `rote_reconcile_abandoned_total`, `rote_unrecorded_commits_detected_total`, `rote_verify_decisions_total{decision}`, `rote_reconcile_decisions_total{decision}` | counter | worker |
| `rote_telemetry_errors_total{kind}` | counter | both |

**The numbers on a dashboard are for watching. Evidence comes from the oracle and the database.** A killed worker's
counters die with it, and what happened between its last scrape and its death is not counted.

## Observability

Jaeger shows one job's story across workers; Prometheus and Grafana show the fleet as a whole. All three are in
`docker-compose.yml`, pinned by version and digest and provisioned from files under
[`observability/`](../observability/), so `docker compose up` brings the dashboard with no clicks. No fleet service
depends on them.

| Panel | Query |
| --- | --- |
| Jobs per minute, by outcome | `sum by (outcome) (rate(rote_jobs_completed_total[1m])) * 60` |
| Job duration p95 / p50 | `histogram_quantile(0.95, sum by (le) (rate(rote_job_duration_seconds_bucket[2m])))` (and 0.5) |
| Queue depth per bank | `sum by (tenant) (rote_queue_depth)` |
| Workers alive | `rote_workers_alive` (`sum(up{job="worker"}) or vector(0)`), against `count(up{job="worker"})` |
| Recoveries by result and kind | `sum by (result, kind) (increase(rote_recoveries_total[5m]))` |
| Crash budget in use | `sum(rote_jobs_crashes_sum)`, and `sum by (kind) (increase(rote_worker_crashes_total[5m]))` |
| Duplicates / illegal transitions / reconciles abandoned | `sum(increase(rote_<name>_total[$__range]))`; the first two must read 0 |
| Breaker opens (in range) | `sum(increase(rote_breaker_opens_total[$__range])) or vector(0)` |
| Breaker state | `rote_breaker_state`, a state timeline per (capability, bank): closed, half-open, open |
| Breaker: consecutive failures and rolling confidence | `rote_breaker_consecutive_failures` and `rote_breaker_rolling_confidence`, with 5 and 0.8 drawn as thresholds |
| Jobs held by an open breaker | `rote_breaker_held_jobs` |
| Telemetry drops and errors | `sum by (kind) (increase(rote_telemetry_errors_total[5m]))` |
| Retries, browser contexts | `rote_job_retries_total`, `rote_screenshot_retries_total`, `rote_browser_contexts_in_use` |

Counters go through `rate` / `increase` because a killed worker's counter resets.

**The proof run.** A script ([`scripts/observability-proof.ts`](../scripts/observability-proof.ts)) makes the README's
two screenshots from a chaos run's own data: it takes the dashboard during the run, only after several kills,
recovered crashes and a verify decision have shown, and it picks the traced job by rules from the run's rows, never
by hand. In the [proof run](../evidence/proof/observability/README.md) (seed 1174209424: 300 transfers, 42 kills and
a 45 s freeze) the oracle read 300/300 ok and 0 duplicates, all 300 traces were read back (5,563 spans, 0 orphans),
and the whole stack of 10 containers peaked at 1,552 MiB with nothing killed for memory. With Jaeger and Prometheus
stopped 75 s into [another run](../evidence/proof/telemetry-failure/chaos-telemetry-stopped-seed-2079684057/check.txt),
the workers logged `telemetry: degraded` 7 times and carried on: 100/100 ok, 0 duplicates.

**Limits.**
- **Orphan spans, from one window only.** A holder span is emitted right after the write that closed its row. That
  is the holder's own closing write, or a recovery's, when the recovering worker emits the dead worker's holder. A
  worker killed in the export window right after that write loses the span, so the children already exported show a
  missing parent. Nothing can emit it again: the row is closed and the process that would emit it is dead.
  - **Every chaos run with the stack up measures this.** An orphan passes only when the worker that should have
    emitted its parent (named by the row, a recovery by its own record) was killed within 3 s of that write.
    Anything else fails the run, a lost lease included.
  - **Measured:** 0 in the proof run. An earlier 100-job run had 30 orphans on 2 jobs, each explained by a kill
    0.16 s and 0.06 s after the worker's own `success` write.
  - **A recovering worker killed this way:** a 300-job run lost 13 spans while its ledger read 300/300 ok ([the
    account](../evidence/proof/observability/README.md#earlier-attempts)). The worker that recovered the job was
    killed 155 ms after its recovery write. That run failed under the first version of the rule, which only knew
    the holder's own write; judged again by this one, every orphan is explained.
- **Grafana is anonymous and read-only, for local use only.** No login and no admin user, on 127.0.0.1. Never publish
  this configuration on a network.
- **Jaeger keeps traces in memory**, so a stop loses them. Prometheus keeps its data in an anonymous volume that
  survives restarts; for a clean dashboard run `docker compose rm --stop --force --volumes prometheus` first.
