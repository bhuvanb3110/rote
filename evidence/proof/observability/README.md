# The observability proof: one chaos run, its dashboard and one recovered job's trace

`npm run observability-proof -- --out evidence/proof/observability --jobs 300 --duration 450s`, on a clean tree
(code `b7904b8`, seed 1174209424). The script brings Jaeger, Prometheus and Grafana up empty, runs the chaos run as a
child, takes the dashboard picture **during** the run, and after the run picks the trace's job **by rules, from the
run's own rows** ([`scripts/lib/proofPick.ts`](../../../scripts/lib/proofPick.ts)). Nothing in either picture was
chosen by hand.

## The chaos run: PASS ([`chaos/check.txt`](chaos/check.txt))

| | |
| --- | --- |
| Transfers | 300 on 4 workers, 3 banks |
| Faults | 42 worker kills (every 5–15 s for 450 s), one 45 s freeze of a worker |
| Ledger oracle (the bank's own ledger, read by a script) | **300 ok, 0 duplicates, 0 lost**, 0 mismatches, 0 orphan rows |
| Recoveries | 21 requeued after a crash, 8 verifies claimed, 8 found the transfer already done |
| Traces read back from Jaeger | 300/300 jobs, 5,563 spans, **0 orphan spans** |
| Memory | whole stack peak 1,551.9 MiB of the Docker VM's 3,920 MiB; no container OOM-killed |
| Credentials | none in the traces, rows, API responses, container logs, page texts or PNGs |

## The dashboard ([`dashboard-during-chaos.png`](dashboard-during-chaos.png))

Taken at 11:46:21 UTC, about two minutes into the kills, once the run had shown **7 kills, at least 4 recovered
crashes and 1 verify decision**. The script counts kills from the chaos run's own event lines; the other two come
from Prometheus ([`dashboard-queries.json`](dashboard-queries.json) holds the answers it acted on, and the series
behind each panel). "Workers alive" dips at each kill and restart; the crash budget and retries rise; one recovery
is `already_done / recovered`; duplicates, illegal transitions and abandoned reconciles read 0.

## The trace ([`trace-recovered-job.png`](trace-recovered-job.png))

Job `3623ebc3…` ([`job-rows.json`](job-rows.json), [`trace-recovered-job.json`](trace-recovered-job.json)):

1. Worker A (`6e57ea55df21-7-e80f`, rote-worker-3) ran the transfer's steps, wrote its **commit intent**, and
   clicked **Submit**: both spans are in the trace.
2. The chaos schedule killed rote-worker-3 at 51.978 s. The bank had taken the transfer.
3. Worker B (`4a897608c5c6-7-572c`) recovered the job: it closed A's attempt as crashed and emitted A's attempt span
   for it (`job.attempt.recovered`, `synthesized = true`, `commit_intent = true`, transition T6.4), so A's exported
   steps have their parent.
4. B's `commit.verify` looked the transfer up in the bank's history, found it (`already_done`), and completed the
   job **without resubmitting**. The bank's ledger has exactly 1 row for it.

Six jobs qualified by their rows; [`pick.json`](pick.json) ranks them and says why two near ones did not qualify.
The pick requires worker A's commit intent in the trace and prefers its Submit too. The Submit's span seldom
survives the kill: it ends only when the confirmation page shows, and step-12 and the completion follow within a
few hundred milliseconds, inside the 500 ms span-export delay. This job is the one of six where it did.

## Earlier attempts

Eleven earlier runs of the script are kept as they finished, with what each taught the script:
[the step's evidence index](../../history/step-17/README.md#the-observability-proofs-attempts). Every chaos run
among them passed except attempt 10's. Its ledger was 300/300 ok, but it failed on 13 unexplained orphan spans: the
worker that recovered a job was killed 751 ms after it wrote the recovery, before its span export left. (The kill
was issued 155 ms after that write; 751 ms is when it was logged.) The orphan rule now excuses exactly this case, by
that kill of the recovering worker; judged again, all of attempt 10's orphans are explained (D92).
