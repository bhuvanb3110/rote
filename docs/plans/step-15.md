# Step 15: the load test (plan, written first)

Reads `CLAUDE.md`, `docs/plans/day4-roadmap.md` (row 15, Risks), `docs/FLEET_BRIEF.md` ("Load test" and the
2026-11-09 amendments), REPO_NOTES limitation 7 (the hot tenant), and D18 (the per-tenant cap). Branch
`feat/day4-15-load`, from `main` at `8d8b487` (PR #9 merged). Per the step's request, this plan is written first and
the build follows it directly (no separate approval round).

## What is measured

- **Worker counts 1, 2, 4, 6 and 8**, the observability stack off (reviewer decision 9). An OOM at 8 is a finding,
  not a failure; the per-worker memory limit stays at `700m`.
- **200 transfer jobs per run, no chaos:** no kills, no pauses, every bank fault knob off. The breaker stays on, at
  its production defaults (it is what ships); a run with a breaker open is reported.
- **The per-bank cap.** It is not an env variable: it is `tenants.max_concurrent` in Postgres (D18; 2 per bank by
  default). Each run sets it to **8 for all three banks**, the most workers in the matrix, so it can never bind
  (8 workers hold at most 8 jobs in all). The value found is restored when the run ends, failure or not.
- **Order:** one warm-up run (4 workers, 40 jobs), labelled `warmup` and left out of every number. Then 3
  repetitions of 1, 2, 4, 6, 8, in that order each time: 15 runs.
- **Each run starts clean:** queue tables truncated, the bank's ledger reset and its knobs off, and the worker
  containers started fresh. The whole stack except Postgres is stopped at the end of each run, so each run also gets
  a fresh bank process. Every worker is healthy before the first enqueue, so browser start-up is not timed.

Per run:
- **Throughput** = terminal jobs / (last job end − first attempt start), from the database's own timestamps.
- **Job duration** = first attempt start to the job's last recorded end; p50 and p95.
- **Samples every ~3 s:**
  - `docker stats`: CPU and memory per container (each worker, the bank, the API, Postgres);
  - the Docker VM's CPU busy share and available memory, from `/proc/stat` and `/proc/meminfo` read inside the
    Postgres container (they are the VM kernel's);
  - the host's free memory and CPU.
- **For the bottleneck:**
  - the worker idle gap (one attempt's end to the same worker's next start: dequeue cost, limitation 7);
  - OOMKilled on every container;
  - the bank's CPU against one core (it is a single Node process).
- **The ledger oracle** ends every run. A run that fails it is reported, never dropped.
- **The laptop's sleep setting** (`powercfg`) is logged once in the evidence.

## What is built (code outside the fleet core; no fleet code changes)

- `scripts/lib/load.ts` (pure, unit-tested in `scripts/lib/load.test.ts`):
  - the run plan;
  - per-run metrics from job and attempt rows;
  - the `/proc` parsers;
  - the sample statistics;
  - median and min–max per worker count, and the speed-up against ideal;
  - the SVG chart.
- `scripts/load-run.ts`: one run, its evidence, `run.json` written last.
- `scripts/load-test.ts`, unattended and resumable, like `chaos-seeds`:
  - `--out` is required;
  - it refuses a folder holding runs from another commit;
  - it saves the run order up front;
  - it skips finished runs, and sets an interrupted run's folder aside (never deletes it);
  - each run is a child process;
  - it rewrites the summary after every run;
  - it stops the stack at the end and on Ctrl-C.
- `scripts/load-report.ts`: `summary.json`, `summary.md` and `throughput.svg` from the run folders alone.
- Evidence: `evidence/load-test/` (the user's name for it; the brief said `evidence/fleet-load/`).

## Docs

- README: the "Throughput so far" row is replaced by one line of the measured result, plus the chart. No Day,
  Step or D-numbers, and every number is linked.
- `docs/FLEET_DESIGN.md`: the results and the bottleneck analysis.
- `docs/OPERATING.md`: how to run the load test.
- REPO_NOTES: a Step 15 section.
- DECISIONS: D79 (the method), D80 (the finding).

## Proof

As the step's request sets it: the harness is outside the fleet core.
- `npm run test:fast` before each commit, the full `npm test` once before the push, and `npm run check:links`.
- The suite never runs while a fleet is up.
- If a fleet code change turns out to be needed: stop and ask.

## Built

*(Filled in after the runs.)*
