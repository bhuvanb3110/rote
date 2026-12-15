# rote

Record once, replay many: crash-safe automation for legacy bank back-office web apps that have no API.

[![ci](https://github.com/bhuvanb3110/rote/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/bhuvanb3110/rote/actions/workflows/ci.yml?query=branch%3Amain)

## What it is

rote automates back-office tasks in web apps that offer no API, only screens. An LLM discovers a task once by
driving the real UI, and the run compiles into a typed, versioned capability artifact that must be approved before
it runs unattended. A fleet of workers then replays that artifact deterministically, with no model calls at run
time. Irreversible actions, such as a money transfer, run crash-safely: a worker can die at any moment, and before
anything is retried the fleet reads the bank's own history to learn whether the transfer already happened.

**Resume summary:** Built rote, a crash-safe automation fleet for bank back-office web apps with no API (TypeScript,
Playwright, Postgres, Docker, OpenTelemetry): an LLM records each task once and workers replay it with no model calls;
across [10,000 chaos-tested transfers with 1,582 worker kills](evidence/proof/chaos-20-seeds/tally.md) it made 0
duplicate and 0 lost transfers, and its tests catch [19/19 planted bugs](evidence/proof/mutation-check/report.md).

## Results

Every number is read from a committed, script-written run. Correctness is judged only by the mock bank's own ledger.

| What was tested | Result | Evidence |
| --- | --- | --- |
| Chaos: 20 seeded runs × 500 transfers on 4 workers, a worker killed every 5–15 s, plus one 45 s freeze per run | 10,000 transfers, 1,582 kills: **0 duplicate transfers, 0 lost jobs**. 1 job went to a person by design (it hit the 5-death crash cap); the ledger shows no money moved for it | [tally](evidence/proof/chaos-20-seeds/tally.md), [write-up](evidence/proof/chaos-20-seeds/README.md), [independent recount](evidence/proof/chaos-20-seeds-recount/recount.txt) |
| Crash-point matrix: a worker killed at each of 16 points in a transfer, plus 7 two-fault recovery scenarios | **23/23**, exactly 1 ledger row each, at production timing (30 s lease, 10 s heartbeat) and at 5 s / 2 s | [production timing](evidence/proof/crash-matrix-30s-10s/README.md), [the shipped code](evidence/proof/crash-matrix-5s-2s/matrix.md) |
| Mutation check: known bugs planted one at a time, including screenshots taken without their credential mask (in replay and in discovery) | **19/19** caught by the tests | [report](evidence/proof/mutation-check/report.md) |
| Circuit breaker: one bank's Transfer button renamed for 74 s, 4 workers, 200 transfers over three banks | A broken locator stopped after **6 failed attempts and 0 failed jobs**, against **75 failed attempts and 16 failed jobs** without the breaker. The other banks kept running; 0 duplicates, 0 lost in both | [with the breaker](evidence/proof/breaker/demo-hard/check.txt), [without](evidence/proof/breaker/demo-hard-no-breaker/check.txt) |
| A fresh clone, running the Quickstart below verbatim (at commit `b64d75c`) | PASS: every command exit 0; the chaos run 100/100 ok, 0 duplicates, 0 lost, 0 orphan spans; Grafana and Jaeger show the run | [log](evidence/proof/clean-clone-check/README.md) |
| Telemetry does not change outcomes | Jaeger and Prometheus stopped mid-run: 100/100 ok, 0 duplicates. Crash matrix with every export failing: 23/23 | [chaos](evidence/proof/telemetry-failure/chaos-telemetry-stopped-seed-2079684057/check.txt), [matrix](evidence/proof/telemetry-failure/crash-matrix-telemetry-dead/matrix.md) |
| Load test: 200 transfers per run, no faults, 3 runs each at 1, 2, 4, 6 and 8 workers on one 4-core laptop | Median **33.4 → 74.7 → 79.2 jobs/min** at 1 → 4 → 8 workers: 2.2× at 4 workers, then flat, because the laptop's CPU runs out (the bank, Postgres and the queue stay far from their limits). 0 duplicates, 0 lost in all 16 runs. 4 workers is the operating point on this laptop; beyond that, add CPU or machines | [summary](evidence/proof/load-test/summary.md), [analysis](docs/FLEET_DESIGN.md#how-fast-it-goes-the-load-test) |

![Throughput against workers: the median flattens near 80 jobs/min from 4 workers on, far below ideal scaling](evidence/proof/load-test/throughput.svg)

## The problem

- A worker clicks **Submit transfer**, then dies before it records that it did.
- The bank has no API to ask whether the transfer went through, and its form has no idempotency key.
- A blind retry pays twice. Never retrying loses jobs.

## How it works

- **A Postgres job queue.** Workers take jobs with `SELECT … FOR UPDATE SKIP LOCKED`, so they never block each other,
  and job state, leases and the commit intent change together in one transaction.
- **Leases, heartbeats and fencing tokens.** A worker holds a job by a 30 s lease on the database clock, renewed every
  10 s. Every lease bumps the job's fencing token, and every write is fenced on it, so a worker that lost its job
  cannot change it.
- **A commit intent right before the irreversible click.** Before Submit, the worker records an intent. A job that dies
  before its intent is simply re-run. A job that dies after it is never retried blindly.
- **Verify through the bank's own history page.** Each transfer carries the job's key in its memo. Recovery searches
  the history for it, waits a settle period and looks again, and resubmits only when both looks find nothing.
- **Escalate when unsure.** Two matches, an unreadable page, a bank outage longer than 10 minutes, or 5 worker deaths
  on one job past its intent: the job goes to `needs_human` with its evidence, instead of a guess.
- **A reconcile pass.** One window no client-side design can close remains: a frozen worker waking and clicking late.
  Every job decided by "not found" is re-read later, and a second row is flagged loudly.

```mermaid
flowchart LR
    client(["Client"]) -->|"POST invoke + Idempotency-Key"| api["API"]
    api -->|"enqueue"| pg[("Postgres<br/>jobs, leases, intents")]
    workers["Workers<br/>one Chromium each"] -->|"SKIP LOCKED dequeue,<br/>heartbeat, fenced writes"| pg
    workers -->|"the UI only:<br/>transfer, history search"| bank["Mock bank web UI"]
    oracle["Ledger oracle<br/>(the judge)"] -.->|"reads the ledger"| bank
    api -.->|"OTLP spans"| jaeger["Jaeger"]
    workers -.->|"OTLP spans"| jaeger
    prom["Prometheus"] -.->|"scrapes metrics"| workers
    prom -.->|"scrapes metrics"| api
    grafana["Grafana"] -.->|"queries"| prom
```

A job's life (the full state machine, with every transition, is in [the design doc](docs/FLEET_DESIGN.md)):

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running: a worker takes the lease
    running --> queued: worker died before the intent
    running --> committing: intent written, then Submit
    running --> business_outcome: the bank refused
    running --> failed: out of attempts
    committing --> succeeded: confirmation seen
    committing --> verifying: worker died or reply lost
    verifying --> succeeded: found in the history
    verifying --> queued: absent twice, resubmit
    verifying --> needs_human: ambiguous or unreadable
    succeeded --> [*]
    business_outcome --> [*]
    failed --> [*]
    needs_human --> [*]
```

## What it looks like

![Grafana "rote fleet" dashboard during chaos run seed 1174209424, taken after 7 kills, at least 4 recovered crashes and 1 verify decision(s): workers alive dips below 4 at each kill and restart, and the crash budget and recoveries panels rise.](evidence/proof/observability/dashboard-during-chaos.png)

The Grafana dashboard during a chaos run, after 7 kills: workers alive dips at each kill and restart, the crash
budget rises, and a recovery is counted. The must-be-zero counters read 0.

![Jaeger trace of one job from chaos run seed 1174209424: worker A wrote its commit intent and clicked Submit, then was killed (its attempt recovered and synthesized); worker B's verify found the transfer already done in the bank's history, and the job completed without resubmitting.](evidence/proof/observability/trace-recovered-job.png)

One job's trace: worker A wrote its commit intent, clicked Submit and was killed; worker B found the transfer in the
bank's history and finished the job without paying again. Both pictures are made by a script from the run's own
data, a run of 300 transfers and 42 kills with 0 duplicates ([how](evidence/proof/observability/README.md)).

## Quickstart

Prerequisites: Node 22+ and Docker with Compose. The whole stack of 10 containers peaked at 1,552 MiB in a
[measured run](evidence/proof/observability/README.md).

```
git clone https://github.com/bhuvanb3110/rote.git
cd rote
npm ci
cp .env.example .env                          # fake per-tenant bank credentials
docker compose up -d --build                  # Postgres, mock bank, API, 4 workers, Jaeger, Prometheus, Grafana
npm run chaos -- --observability --keep-up    # 100 transfers, seeded kills and a 45 s freeze, then the ledger check
```

The chaos run takes a few minutes and ends with `RESULT: PASS` or `RESULT: FAIL`; its report is written to
`evidence/runs/chaos/<time>-seed-<n>/check.txt` (git-ignored, like every run's default output). While the stack is
still up, open:

- Grafana: <http://127.0.0.1:3000> (the "rote fleet" dashboard is the home page; no login)
- Jaeger: <http://127.0.0.1:16686> (service `rote-api`; one trace per job)

`docker compose down` stops everything. Tests, the crash matrix, the mutation check and every other command are in
[docs/OPERATING.md](docs/OPERATING.md).

## Honest limits

- **A mock bank, not a real one.** It has fake data and an in-memory ledger. Real back-office apps will differ in
  their history pages, session rules and failure modes.
- **One machine.** Docker Compose and one Postgres, with no authentication (a tenant name is not a credential).
  Multiple machines are a design only ([what carries over, what would change](docs/FLEET_DESIGN.md#beyond-one-machine)).
- **The zombie window is detected, not closed.** A worker frozen after its intent, past its lease and the settle
  period, can wake and click after another worker resubmitted. The bank has no lease to check. The window is
  [staged and shown to be caught](evidence/proof/zombie-window-limit/summary.md) by the reconcile pass.
- **The settle period must exceed the bank's history delay** (`ROTE_VERIFY_SETTLE_MS`, default 5 s). Shorter, and a
  "not found" can be wrong ([measured](evidence/proof/settle-vs-history-lag/summary.md)). The fleet cannot check this itself.
- **Grafana is anonymous and read-only, for local use only.** Every port is bound to 127.0.0.1.
- **Traces can have gaps.** A worker killed in the half-second after its last write loses spans that were not yet
  exported. The database and the ledger say what happened; every chaos run with the stack up counts these gaps.

## Repository map

| Path | What is there |
| --- | --- |
| [src/queue/](src/queue/) | The Postgres job queue: enqueue, `SKIP LOCKED` dequeue, migrations runner |
| [src/worker/](src/worker/) | The worker: lease heartbeat, commit intent, recovery, verify, reconcile |
| [src/fleet/](src/fleet/) | The job state machine as pure functions, and its model for property tests |
| [src/replay/](src/replay/) | Deterministic replay of a capability artifact, with no model calls |
| [src/agent/](src/agent/) | LLM discovery: drives the UI once and compiles the artifact |
| [src/catalog/](src/catalog/) | The capability catalog, the approval gate and the HTTP API |
| [src/oracle/](src/oracle/), [src/chaos/](src/chaos/) | The ledger oracle and the seeded chaos schedule |
| [src/telemetry/](src/telemetry/) | OpenTelemetry spans and metrics, behind one seam |
| [db/migrations/](db/migrations/) | Forward-only SQL |
| [mock-app/](mock-app/) | The mock bank, with three tenants and fake data |
| [artifacts/](artifacts/) | The approved capability artifacts |
| [scripts/](scripts/) | Chaos, the crash matrix, the mutation check, the proof scripts |
| [observability/](observability/) | Jaeger, Prometheus and Grafana configuration, the dashboard |
| [evidence/](evidence/README.md) | `proof/`: the runs behind every number here; `history/`: every other run of the build |

## Further reading

- [docs/FLEET_DESIGN.md](docs/FLEET_DESIGN.md): the fleet's design, its guarantees, and why each choice was made.
- [docs/OPERATING.md](docs/OPERATING.md): setup, tests, CI, chaos, the crash matrix, operating commands, observability.
- [docs/CAPABILITIES.md](docs/CAPABILITIES.md): discovery, the capability artifact, the catalog API and approval.
- [docs/DECISIONS.md](docs/DECISIONS.md): every design decision, with the alternatives considered.
- [evidence/README.md](evidence/README.md): the index of the proof runs, and of the build's other runs.
- [docs/history/](docs/history/MOVES.md): the build's plans and notes, in order, and where each file moved.
- [REPORT.md](REPORT.md): the replay engine's report: artifact schema, determinism, tenants, escalation, safety, and
  the design for desktop apps.
