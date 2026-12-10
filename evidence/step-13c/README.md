# Step 13c evidence: Jaeger, Prometheus, Grafana; the two proof screenshots

The plan is `docs/plans/step-13c.md`. The decisions are D70 (the stack), D71 (the orphan measurement) and D72 (the
screenshots), plus amendments to D35, D64 and D68. The reviewer decisions it starts from are in
`docs/plans/step-13.md`, "Reviewer decisions on 13b". Decision 2 was corrected the same day; the correction is
recorded there.

Every number below was written by a script. The final proof ran on **`777e30c`** (the last code/docs commit). The fleet
was down for every test run.

| Proof | Files | Result |
| --- | --- | --- |
| Baseline on `main` (`76e2990`), before any change | `npm-test-baseline-main.txt` | 76 files, **810/810** |
| `npm test` per commit (each in the second worktree, on exactly that commit) | `npm-test-kind-label.txt` (`69018e1`), `npm-test-onstep-ci.txt` (`7ed6848`, covering `06fee3c`), `npm-test-orphans.txt` (`fe53e21`), `npm-test-observability.txt` (`a6748c3`), `npm-test-chaos.txt` (`5f44e09`), `npm-test-proof-script.txt` (`526afd9`), `npm-test-78c831a.txt`, `npm-test-c4e0bbe.txt`, `npm-test-81b7437.txt` | all green: 815, 815, 829, 841, 856, 880, 880, 880, 880. **The three fix commits (`78c831a`, `c4e0bbe`, `81b7437`) were tested after they were committed.** Before committing, they passed only the config test and both compilers. They change `scripts/observability-proof.ts` and the dashboard JSON, which no other test loads |
| **`npm test` ×3 on the final commit** | `npm-test-final-1.txt`, `-2`, `-3` | **82 files, 880/880, 0 skipped, three times** (264.8 s, 265.7 s, 271.2 s), on `777e30c` |
| Typecheck, and the image's own build (`tsc -p tsconfig.json`) | (run before each code commit) | clean |
| **Crash matrix at 5/2** | `crash-matrix/` (`check.txt`, `matrix.md`), `crash-matrix-stdout.txt`, `crash-matrix-pruned.txt` | **23/23, RESULT: PASS**, on `777e30c` |
| **`crash-matrix-telemetry-dead`** (the workflow, by `workflow_dispatch` on the branch) | (GitHub Actions; the run id and verdict are in the PR's conversation) | dispatched after the push; this file is committed before the run exists |
| **Mutation check** | `mutation-check/`, `mutation-check-stdout.txt` | **16/16 caught, RESULT: PASS**, on `777e30c` (mutant 16 caught in 1.3 s, the slowest 30.2 s) |
| **`npm audit`** | `npm-audit.txt` | **0 vulnerabilities** |
| **Canonical chaos run** (the screenshots; the stack up from the start) | `observability-proof-seed-2079684057/` (the proof's files; `chaos/` is the run) | **PASS**: 100/100 ok, 0 DUPLICATE, 0 LOST, 13 kills + the 45 s pause; 100/100 traces read back, 1 846 spans, **0 orphans**; whole stack peak **1 504 MiB**, no OOM on 10 containers |
| **Telemetry stopped mid-run** (same seed; `jaeger` and `prometheus` stopped at 75 s) | `chaos-telemetry-stopped-seed-2079684057/` | **PASS**: 100/100 ok, 0 DUPLICATE, 0 LOST, 13 kills, 3 `already_done`; 7 `telemetry: degraded` lines after the stop; orphans not measured (Jaeger's store went with it); stamped `81b7437` (clean) |
| The image | `image.txt` | 3,752,931,326 bytes: +84,367 over 13b (compiled code; no new npm dependency) |
| Evidence credential gate (D67) | each run's `check.txt` / `proof.txt`; by hand: `npm run check:evidence-creds -- --dir evidence/step-13c` | none found (by hand: 452 files, 6 `ROTE_CRED_*` values, **PASS**) |

## The two screenshots

Both are made by `npm run observability-proof -- --seed 2079684057` (D72), from attempt 5 below.

- `dashboard-during-chaos.png`: Grafana's "rote fleet" dashboard, taken **during** the run. Prometheus had answered
  `min_over_time(rote_workers_alive[51s]) = 3` and `sum(increase(rote_recoveries_total[86s])) = 1.02`
  (`dashboard-queries.json`, with the series behind the panels).
- `trace-recovered-job.png`: Jaeger's trace of job `5e424a93-4eb9-4a40-849c-78e763e955e7`.
  - Worker A, `03bd91a12347-7-bea2` on `rote-worker-1`, was killed at 27.9 s with its intent written.
  - Worker B, `054cc35b8a2b-7-cc11` on another replica, recovered it at T6.4. B's verify read the bank's history once
    and found the transfer: `already_done`. No second attempt was made, and the ledger has 1 row.
  - `pick.json` lists both qualifying jobs and one rejected near job, with the reasons. `job-rows.json` holds the
    job's rows, and `trace-recovered-job.json` the trace as Jaeger returned it.
- `screenshots.json` holds each image's alt text, the same text the README uses.
- **The credential gate** ran on each page's text before its screenshot, on each PNG's text chunks (none: Playwright
  writes none), on the alt texts, and on every file under the folder (`proof.txt`).

## The five attempts (D72)

| Folder | Seed | Chaos | Why it is not the canonical one |
| --- | --- | --- | --- |
| `observability-proof-seed-412432443-no-qualifying-job/` | 412432443 | PASS | No job qualified (`pick.json`). Its one near job had a dead verifier and was resubmitted after a [0, 0] verify |
| `observability-proof-seed-2079684057-trace-clipped/` | 2079684057 | PASS | The trace image (kept) is cut off below the verify's detail. The clip was taken at the last "rote-worker" text in DOM order. **This run measured 30 orphan spans on 2 jobs, all explained** (`chaos/orphans.json`, `chaos/orphan-traces.json`) |
| `observability-proof-seed-2079684057-stale-prometheus/` | 2079684057 | PASS | The dashboard (kept) shows the previous attempt's tail: Prometheus's data survived `docker compose stop`. Fix: recreate the containers |
| `observability-proof-seed-2079684057-stale-volume/` | 2079684057 | PASS | Still stale (kept): the image's `VOLUME /prometheus` survives `--force-recreate`. Fix: remove the anonymous volumes, and check Prometheus is empty before the run |
| `observability-proof-seed-2079684057/` | 2079684057 | PASS | **The canonical run** |

The superseded folders were renamed after their runs, so the paths inside their `proof.txt` name the original folder.
Their passing dashboard images were deleted, under the rule "PNGs only for failing scenarios plus one canonical run".
The run is stamped `81b7437+dirty`. The uncommitted changes were docs only (`docs/DECISIONS.md`, `docs/REPO_NOTES.md`,
317 added lines, committed in `777e30c`), with no code.

## What the orphan measurement found

- **Canonical run:** 0 orphans in 1 846 spans.
- **Attempt 2:** 30 orphans, 15 each on jobs `ca48f9b6…` and `e8470715…`. Each was a worker killed after its own
  `success` write and before its `job.attempt` was exported: the kills were issued 0.16 s and 0.06 s after the close.
  Every orphan's missing parent is that attempt's deterministic id, and every orphan came from the worker that closed
  it (D68's amendment). The run passed. Without those two kills in the window it would have failed.
- **Stop run:** not measured, as designed.

## Memory (D70; `chaos/memory-totals.jsonl`, `chaos/docker-stats.jsonl`)

The whole stack (10 containers: postgres, bank, api, 4 workers, jaeger, prometheus, grafana) peaked at:

| Run | Peak, all containers | Samples |
| --- | --- | --- |
| attempt 1 (seed 412432443) | 1 507.5 MiB | 29 |
| attempt 2 | 1 497.2 MiB | 21 |
| attempt 3 | 1 543.1 MiB | 19 |
| attempt 4 | 1 446.8 MiB | 21 |
| **canonical (attempt 5)** | **1 504.4 MiB** | 23 |
| stop run | 1 434.6 MiB | 20 |

The Docker VM has 3 920 MiB. Nothing was OOM-killed in any run, so there is no Compose profile. Per container, in the
canonical run: Grafana 405.8, the API 150.1, the workers 211.2–229.8, Postgres 71.9, Prometheus 51.6, the bank 43.1
and Jaeger 24.0 MiB.

## Screenshots of the crash matrix

It copied 594 PNGs, and all 23 scenarios passed. Only the canonical `after-submit`'s 20 are kept
(`crash-matrix-pruned.txt` lists the rest per scenario). Every `run.jsonl`, log and JSON file is kept.

## Reproduce

```
docker compose up -d postgres
npm test                                                  # x3, nothing else running
npm run crash-matrix -- --lease-seconds 5 --heartbeat-seconds 2 --expect step-10 --reconcile-margin-seconds 5 --drain-timeout 90s --out <dir>
npm run mutation-check -- --out <dir>                     # not the default --out
npm run observability-proof -- --seed 2079684057          # ~6 min; a seed may produce no qualifying job: rerun
npm run chaos -- --seed 2079684057 --observability --stop-telemetry-at 75s --out <dir>
npm audit
```
