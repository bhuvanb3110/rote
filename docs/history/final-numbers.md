# Final numbers (for the demo slide)

Every headline number of the fleet build, each with the committed run it is read from. Every run was written by a
script and judged by the mock bank's own ledger (the oracle), never by the fleet's own records. Paths are relative to
this file. Written 2026-12-14, at the end of the build.

## Correctness under failure

| Number | What it means | Evidence |
| --- | --- | --- |
| **10,000** transfers, **1,582** worker kills | 20 seeded chaos runs × 500 transfers on 4 workers; a worker killed every 5–15 s and one 45 s freeze per run | [tally](../../evidence/proof/chaos-20-seeds/tally.md) |
| **0** duplicate transfers, **0** lost jobs | across those 10,000 | [tally](../../evidence/proof/chaos-20-seeds/tally.md), [independent recount](../../evidence/proof/chaos-20-seeds-recount/recount.txt) |
| **20/20** seeds passed; **9,999** succeeded; **1** escalated | the one job hit the 5-death crash cap and went to a person, with 0 ledger rows (no money moved) | [write-up](../../evidence/proof/chaos-20-seeds/README.md) |
| **23/23** crash points | a worker killed at each of 16 points of a transfer plus 7 two-fault recovery scenarios, exactly 1 ledger row each, at production timing (30 s lease, 10 s heartbeat) | [matrix](../../evidence/proof/crash-matrix-30s-10s/matrix.md) |
| **23/23** at 5 s / 2 s | the same matrix on the fleet code as shipped | [matrix](../../evidence/proof/crash-matrix-5s-2s/matrix.md) |
| **19/19** planted bugs caught | each known bug planted one at a time must turn the tests red; the last two drop the screenshot credential mask (replay, discovery) | [report](../../evidence/proof/mutation-check/report.md) |
| **100/100** with telemetry stopped; **23/23** with every export failing | telemetry never changes an outcome | [chaos](../../evidence/proof/telemetry-failure/chaos-telemetry-stopped-seed-2079684057/check.txt), [matrix](../../evidence/proof/telemetry-failure/crash-matrix-telemetry-dead/matrix.md) |
| **2** rows, flagged | the one window no client can close (a frozen worker clicks late): the duplicate happens and the reconcile pass flags it | [zombie window](../../evidence/proof/zombie-window-limit/summary.md) |
| **2** failed → **100/100** | a bank outage plus kills, before and after the two budgets (attempts vs crashes) | [before](../../evidence/proof/bank-fault-kills-seed-41379566/README.md), [after](../../evidence/proof/bank-fault-kills-seed-41379566-after-fix/check.txt) |
| **0** escalated | the bank down 30 s during verifies: every verify deferred and was decided after it came back | [outage](../../evidence/proof/verify-bank-outage-30s/summary.md) |

## The circuit breaker (one bank's Transfer button renamed for 74 s, 4 workers, 200 transfers over three banks)

| | With the breaker | Without |
| --- | --- | --- |
| Failed attempts | **6** | **75** |
| Failed jobs | **0** | **16** |
| Other banks while it was open | kept completing (59 and 58 transfers) | kept completing |
| Duplicates, lost | 0, 0 | 0, 0 |
| Evidence | [with](../../evidence/proof/breaker/demo-hard/check.txt) | [without](../../evidence/proof/breaker/demo-hard-no-breaker/check.txt) |

## Throughput (one 4-core laptop, 200 transfers per run, no faults, 3 runs per point)

| Workers | 1 | 2 | 4 | 6 | 8 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Jobs/min (median) | 33.4 | 56.3 | **74.7** | 77.4 | 79.2 |
| p50 job (s) | 1.7 | 2.0 | 3.1 | 4.4 | 5.5 |

- **2.2×** at 4 workers, then flat: the laptop's CPU runs out (the bank, Postgres and the queue stay far from their
  limits). 4 workers is the operating point; beyond it, add CPU or machines.
- **0** duplicates, **0** lost in all **16** runs.
- Evidence: [summary](../../evidence/proof/load-test/summary.md), [chart](../../evidence/proof/load-test/throughput.svg).

## The proof run and the clean clone

| Number | What it means | Evidence |
| --- | --- | --- |
| **300/300** ok, **0** duplicates, **42** kills | the chaos run behind the README's two pictures, with the observability stack up | [check](../../evidence/proof/observability/chaos/check.txt) |
| **300/300** traces, **5,563** spans, **0** orphans | every job's trace read back from Jaeger and checked for spans without a parent | [check](../../evidence/proof/observability/chaos/check.txt) |
| **1,552 MiB** | the whole stack of 10 containers at its peak, of the Docker VM's 3,920 MiB; nothing killed for memory | [check](../../evidence/proof/observability/chaos/check.txt) |
| **7** kills before the dashboard picture | taken during the run, not at the first kill | [the proof](../../evidence/proof/observability/README.md) |
| **1** job's whole story | worker A's commit intent and Submit, its death, worker B's verify finding the transfer already done, 1 ledger row; picked by rules from 6 that qualified | [the proof](../../evidence/proof/observability/README.md), [pick](../../evidence/proof/observability/pick.json) |

| Number | What it means | Evidence |
| --- | --- | --- |
| **6** commands, all exit **0** | the README's Quickstart run verbatim from a fresh clone of the final branch (`b64d75c`); about 4.5 minutes in all | [log](../../evidence/proof/clean-clone-check/README.md) |
| **100/100** ok, **0** duplicates, **0** lost, **16** kills | the Quickstart's own chaos run in that clone | [check](../../evidence/proof/clean-clone-check/chaos-run/check.txt) |

## Tests

| Number | What it means | Evidence |
| --- | --- | --- |
| **1,052** tests in **96** files, **0** failed | the full `npm test` on the final code (unit, Postgres, browser, slow, bank-port projects), 440 s | [log](../../evidence/history/step-17/test-logs/16-npm-test-full.txt) |
| **0** vulnerabilities | `npm audit` on the final tree | [audit](../../evidence/history/step-17/npm-audit-final.txt) |
