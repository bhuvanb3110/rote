# Evidence

Every number in the [README](../README.md) and [the design doc](../docs/FLEET_DESIGN.md) is read from a committed,
script-written run in [`proof/`](proof/). Correctness is judged by the mock bank's own ledger, read by a script, never
by the fleet's own records. All member and account data is fake seed data; every evidence file is scanned for the fake
credential values before it is committed.

Every other run the build made, including the ones that failed on purpose (a "before" for each "after"), is in
[`history/`](history/), under its original name: [its index](history/README.md). A path written before the files
moved (in a commit message, a code comment, a log) is mapped in [MOVES.md](../docs/history/MOVES.md).

## proof/

| Folder | What it shows | Read first |
| --- | --- | --- |
| [`chaos-20-seeds/`](proof/chaos-20-seeds/) | 20 seeded chaos runs × 500 transfers on 4 workers, a worker killed every 5–15 s and one 45 s freeze per run: 10,000 transfers, 1,582 kills, **0 duplicates, 0 lost**; 1 job escalated by the crash cap, with 0 ledger rows | [`tally.md`](proof/chaos-20-seeds/tally.md), [`README.md`](proof/chaos-20-seeds/README.md) |
| [`chaos-20-seeds-recount/`](proof/chaos-20-seeds-recount/) | An independent, read-only recount of that batch from its raw rows and ledgers: the same verdicts | [`recount.txt`](proof/chaos-20-seeds-recount/recount.txt) |
| [`crash-matrix-30s-10s/`](proof/crash-matrix-30s-10s/) | A worker killed at each of 16 points of a transfer, plus 7 two-fault recovery scenarios, at production timing (30 s lease, 10 s heartbeat): **23/23**, 1 ledger row each | [`matrix.md`](proof/crash-matrix-30s-10s/matrix.md) |
| [`crash-matrix-5s-2s/`](proof/crash-matrix-5s-2s/) | The same 23 scenarios at 5 s / 2 s on the fleet code as shipped: **23/23** | [`matrix.md`](proof/crash-matrix-5s-2s/matrix.md), [`screenshots-pruned.txt`](proof/crash-matrix-5s-2s/screenshots-pruned.txt) |
| [`mutation-check/`](proof/mutation-check/) | 19 planted bugs in the recovery, fencing, verify, reconcile, breaker, telemetry and masking code, one patch each, on the final code: **19/19 caught**, and the tree unchanged after each | [`report.md`](proof/mutation-check/report.md) |
| [`breaker/`](proof/breaker/) | One bank's Transfer button renamed for 74 s: with the breaker, 6 failed attempts and **0 failed jobs** (`demo-hard/`); without it, 75 and 16 (`demo-hard-no-breaker/`); a drifting page opens it on confidence alone (`demo-drift/`); two chaos runs with it on | [`demo-hard/check.txt`](proof/breaker/demo-hard/check.txt), [`demo-hard-no-breaker/check.txt`](proof/breaker/demo-hard-no-breaker/check.txt) |
| [`load-test/`](proof/load-test/) | 200 transfers per run, 3 runs each at 1, 2, 4, 6 and 8 workers: median 33.4 → 74.7 → 79.2 jobs/min; the CPU runs out past 4 | [`summary.md`](proof/load-test/summary.md), [`throughput.svg`](proof/load-test/throughput.svg) |
| [`zombie-window-limit/`](proof/zombie-window-limit/) | A worker frozen after its intent wakes and clicks late: the duplicate happens and the reconcile pass flags it | [`summary.md`](proof/zombie-window-limit/summary.md) |
| [`settle-vs-history-lag/`](proof/settle-vs-history-lag/) | The verify settle period against a lagging history page: rescued inside it, a flagged duplicate beyond it | [`summary.md`](proof/settle-vs-history-lag/summary.md) |
| [`verify-bank-outage-30s/`](proof/verify-bank-outage-30s/) | The bank down 30 s during verifies: every verify deferred and was decided after it came back; none escalated | [`summary.md`](proof/verify-bank-outage-30s/summary.md) |
| [`bank-fault-kills-seed-41379566/`](proof/bank-fault-kills-seed-41379566/), [`…-after-fix/`](proof/bank-fault-kills-seed-41379566-after-fix/) | A bank outage plus kills: 2 jobs failed when kills used up their attempts (kept as it finished); the same seed with two budgets, 100/100 | [`README.md`](proof/bank-fault-kills-seed-41379566/README.md), [`check.txt`](proof/bank-fault-kills-seed-41379566-after-fix/check.txt) |
| [`telemetry-failure/`](proof/telemetry-failure/) | Telemetry never changes outcomes: Jaeger and Prometheus stopped mid-chaos (100/100), and the crash matrix with every export failing (23/23) | [`chaos-…/check.txt`](proof/telemetry-failure/chaos-telemetry-stopped-seed-2079684057/check.txt), [`crash-matrix-…/matrix.md`](proof/telemetry-failure/crash-matrix-telemetry-dead/matrix.md) |
| [`observability/`](proof/observability/) | The README's two pictures: one chaos run (300 transfers, 42 kills, **300/300 ok, 0 duplicates**, 0 orphan spans), its Grafana dashboard taken during the run, and one recovered job's Jaeger trace, picked by rules: worker A's commit intent and Submit, then worker B's verify finding the transfer already done | [`README.md`](proof/observability/README.md) |
| [`clean-clone-check/`](proof/clean-clone-check/) | The README's Quickstart run verbatim from a fresh clone of the final branch: every command exit 0; its chaos run **100/100 ok, 0 duplicates, 0 lost**; Grafana and Jaeger show the run | [`README.md`](proof/clean-clone-check/README.md) |
