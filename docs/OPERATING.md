# Operating rote

Setup, tests, CI, the fleet, the harnesses that prove it, and the commands an operator uses. The design behind all
of it is in [FLEET_DESIGN.md](FLEET_DESIGN.md); the capability side (discovery, replay, the catalog) is in
[CAPABILITIES.md](CAPABILITIES.md).

## Setup

Prerequisites: **Node 22+** (`engines` says `>=22`; CI runs Node 26, the worker image's Node) and **Docker** with
Compose.

```
npm ci
npx playwright install chromium        # the tests and local replays launch Chromium; the fleet's runs inside its image
cp .env.example .env
```

`.env` holds local-only values: the Postgres password and port, the database URLs, and fake per-tenant bank
credentials (`ROTE_CRED_*`) for the workers. `ANTHROPIC_API_KEY` is needed **only** for discovery. Replay, the
fleet and every test run without it.

To replay against the mock bank outside Docker, start it in its own terminal: `npm run mock` (it listens on
`http://localhost:4100`, with fake seed data; see [mock-app/README.md](../mock-app/README.md)).

## Tests

```
docker compose up -d postgres     # postgres:17 on 127.0.0.1:55432, data in the pgdata volume
npm test                          # the full suite; fails loudly (never skips) without Postgres
npm run test:fast                 # unit-db and browser projects only: a quick local loop
npm run test:unit                 # everything except the *.db.test.ts files; no Docker needed
npm run typecheck                 # every file, tests and scripts/ included
npm run db:migrate                # apply db/migrations to the dev database (ROTE_DATABASE_URL)
```

- **Isolation.** The tests use a separate `rote_test` database, created on demand, with one schema per test file.
  They never touch the dev `rote` database. `docker compose down -v` deletes the data volume.
- **Four vitest projects.** `unit-db` holds every file that does not launch Chromium and runs fully parallel. Then
  `browser` and `slow` (the integration files that mostly wait: leases, a slow bank, a 30 s outage, worker child
  processes) share one pool of at most 3 files, in one longest-first queue (`vitest.browser-files.ts`,
  `vitest.sequencer.ts`; a guard test keeps the file lists complete). More parallel Chromium instances on one
  laptop caused resource errors. Last, `bank-port` runs the files that start the mock bank on the fixed :4100
  (`crashSubmit.db.test.ts`, `breakerProbe.db.test.ts`) one at a time, because only one process can hold the port.
  The guard test fails if a file that starts the bank on :4100 is anywhere else.
- **Never run the suite while the 4-worker fleet is up** on an 8 GB machine. The `bank-port` files bind the mock
  bank's port :4100, so the Compose bank must be stopped too.
- **A flaky test is rerun to confirm and reported, never hidden.**

### How much to run before a commit

Proof scales with risk:
- **Docs only:** `npm run check:links`. CI runs the full suite.
- **Code outside the fleet core:** `npm run test:fast` before each commit, the full `npm test` once before pushing.
  CI runs the crash matrix and the mutation check.
- **The fleet core** (`src/queue`, `src/worker`, `src/fleet`, `src/replay`, recovery / verify / reconcile,
  `db/migrations`): `npm test` before each commit and 3 times at the end, plus the crash matrix, the mutation check
  and a chaos run.
- **Never push on a red run.**

## CI

GitHub Actions ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs on every push and pull request to
`main` and `fleet/**`. Every action is pinned by commit SHA.

| Job | What it does | Required |
| --- | --- | --- |
| `test` | Node 26 with a `postgres:17` service (pinned by digest): the image pin check, the evidence credential gate, the link check, Playwright Chromium from the lockfile, `npm run typecheck`, the full `npm test` (its log uploaded as `npm-test-log` on every run) | yes |
| `docker` | Builds the fleet image (never pushed), with the Actions cache | yes |
| `crash-matrix` | The crash-point matrix on Linux with real signals, at a 5 s lease and 2 s heartbeat; a red matrix fails the workflow; the report is uploaded and shown in the job summary | yes |
| `mutation-check` | Every planted bug in `scripts/mutations/` must turn its tests red, and the tree must be unchanged afterwards (Chromium is installed: the screenshot-mask bug is caught by browser tests) | yes |
| `unit-node22` | The pure unit tests on Node 22, the `engines` minimum | no |

- **Branch protection on `main`** requires the four checks above by job name, so the job names must not change.
- **The evidence credential gate** (`npm run check:evidence-creds`) fails if any `ROTE_CRED_*` value from
  `.env.example` appears in an `evidence/` file the branch adds or changes, or in the crash matrix's report.
- **The link check** (`npm run check:links`, [`scripts/check-links.ts`](../scripts/check-links.ts)) fails if a
  relative link or image in `README.md` or `docs/*.md` (not `docs/plans/`) points at a missing file.
- **The image pin check** (`npm run check:playwright-pin`) fails unless the npm Playwright version, the Dockerfile's
  base image and CI agree, the base image is pinned by digest, and every `postgres` image in Compose and the
  workflows is the same `postgres:<major>@sha256:<digest>`. Locally, `npm run check:playwright-pin -- --online` also
  asks the registry that each digest exists and reports a tag that has moved on (a report, not a failure: moving to
  a newer image is a reviewed upgrade).
- **The evidence credential gate reads text; screenshots are masked at the source.** Replay covers every value of a
  capability's `redact` inputs in its screenshots, or writes a solid image instead
  ([CAPABILITIES.md](CAPABILITIES.md)).
- **Dead code** is audited with knip, run rather than installed, at a version at least 7 days old:
  `npm exec --yes --before=<today − 7 days> --package=knip@<version> -- knip --no-progress` (configuration:
  [`knip.json`](../knip.json)). The exports it still reports are kept on purpose: Zod schemas, and the types named by
  exported functions.
- **`npm run clone-size -- --out <dir>`** measures a fresh clone: the `.git` folder, the checkout and `evidence/`.
- **A second workflow,** [`crash-matrix-telemetry-dead.yml`](../.github/workflows/crash-matrix-telemetry-dead.yml),
  runs the same matrix with every telemetry export failing. It runs nightly, on demand, and on pull requests that
  touch `src/telemetry/**`. It is not a required check.
- **Not in CI:** chaos and the 100-job fleet run. They need the Compose stack and minutes of wall time, so they run
  as scripts and their evidence is committed.

## The fleet

```
cp .env.example .env              # once: fake per-tenant bank credentials
docker compose up -d --build      # postgres, bank, api (:8080), 4 workers, Jaeger, Prometheus, Grafana
docker compose down               # stop, keep data (down -v also deletes the volumes)
```

`ROTE_WORKERS` sets the number of workers (default 4). Each worker is limited to 700 MiB, so an out-of-memory kill
is recorded (`OOMKilled` in `docker inspect`) and never mistaken for a chaos kill. `docker compose stop` is graceful:
an in-flight job gets 30 s, then is aborted and recorded. The async API is described in
[FLEET_DESIGN.md](FLEET_DESIGN.md#the-async-api).

### Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `ROTE_LEASE_SECONDS`, `ROTE_HEARTBEAT_SECONDS` | 30, 10 | The lease and its heartbeat; the worker refuses to start unless heartbeat × 2 < lease |
| `ROTE_VERIFY_SETTLE_MS` | 5000 | The pause between the two history lookups. **Must exceed the bank's history visibility delay** |
| `ROTE_VERIFY_DEFER_BACKOFF_SECONDS` | 5 | The first deferral when the bank is unavailable; doubles, capped at 60 s |
| `ROTE_VERIFY_DEFER_BUDGET_SECONDS` | 600 | How long a verify may defer before it escalates as `verify_unavailable` |
| `ROTE_RECONCILE_MARGIN_SECONDS` | 25 | Added to lease + settle: the reconcile runs 60 s after the job ends |
| `ROTE_SHUTDOWN_GRACE_MS` | 30000 | The in-flight job's grace on `docker compose stop` |
| `ROTE_BREAKER_FAILURES` | 5 | Consecutive failures of one (capability, bank) that open its circuit breaker |
| `ROTE_BREAKER_COOLDOWN_SECONDS` | 60 | How long an open breaker holds its jobs before one probe may run |
| `ROTE_BREAKER_WINDOW`, `ROTE_BREAKER_MIN_SAMPLES` | 10, 5 | The rolling confidence: the last N successful runs, and how many it needs before it can open the breaker |
| `ROTE_BREAKER_CONFIDENCE_THRESHOLD` | 0.8 | The rolling confidence below which the breaker opens; the same bar as auto-promotion |
| `ROTE_BREAKER` | on | `off` records no breaker signals (the demo's counterfactual only) |

A breaker setting that does not parse, or is out of range, stops the worker at start. The API reads
`ROTE_BREAKER_MIN_SAMPLES` for its rolling-confidence gauge and only warns on a bad value.

## The judges

Correctness is judged by the mock bank's own ledger, never by the fleet's own state.

```
npm run oracle -- --drain-timed-out --out <dir>       # any time: jobs in Postgres vs the bank's ledger
npm run chaos -- --seed <n>                           # one seeded chaos run of 100 jobs
npm run chaos-seeds -- --seeds 20 --jobs 500 --out <dir>
npm run crash-matrix -- --lease-seconds 30 --heartbeat-seconds 10 --expect step-10 --out <dir>
npm run verify-scenarios -- --family lag|outage       # verify against a lagging history / a 30 s bank outage
npm run mutation-check -- --out <dir>
npm run breaker-demo -- --mode hard|drift [--no-breaker] [--screenshot] --out <dir>
npm run load-test -- --out <dir>                      # throughput at 1, 2, 4, 6 and 8 workers, 3 runs each
```

**Where runs write.** A run given no `--out` writes under `evidence/runs/<script>/` (for example
`evidence/runs/chaos/<time>-seed-<n>/`, `evidence/runs/verify-scenarios/settle-vs-history-lag/`,
`evidence/runs/mutation-check/`). The CLI's own runs (`discover`, `replay`, `catalog invoke`, `operator`) write under
`evidence/runs/cli/<runId>/`. Git ignores `evidence/runs/`, so routine runs never show up as changes. `chaos-seeds`
and `load-test` have no default; their "`--out` is required" messages suggest a folder under `evidence/runs/` too.
Evidence a document will cite is committed on purpose:
- runs the README or [FLEET_DESIGN](FLEET_DESIGN.md) cite go into [`evidence/proof/`](../evidence/proof/);
- a step's other runs go into [`evidence/history/`](../evidence/history/).

CI's evidence credential gate then scans every evidence file the branch adds or changes.

- **Chaos** ([`scripts/chaos.ts`](../scripts/chaos.ts)) builds and starts the stack, resets the queue and the bank's
  ledger, enqueues the jobs through the API, then runs the seeded schedule: a worker killed every 5–15 s and
  restarted, and one 45 s freeze. The harness is the supervisor: Compose never restarts a worker, so every restart is
  logged. It drains until every job is settled, then runs the oracle and the family's judge. Evidence goes to
  `evidence/runs/chaos/<time>-seed-<n>/` by default; the run stops the stack at the end unless `--keep-up`.
  - `--bank-fault` adds the bank down for 30 s and slow for 60 s; `--bank-fault --no-kills` keeps only the bank
    faults.
  - `--observability` brings Jaeger, Prometheus and Grafana up with the run, reads every job's trace back from Jaeger
    afterwards, and fails the run on an unexplained orphan span. `--stop-telemetry-at 75s` stops Jaeger and
    Prometheus mid-run: the oracle must still pass.
  - The seed fixes the schedule (kill times, victims, the freeze), not the interleaving, so runs of one seed are
    compared by verdict, not row by row.
- **Chaos at scale** ([`scripts/chaos-seeds.ts`](../scripts/chaos-seeds.ts)) is the unattended batch. It draws and
  saves every seed up front, runs each as its own process, and rewrites `tally.md` after each one. `--out` is
  required, and a folder holds one commit's seeds: the runner refuses to mix commits. Rerun the same command on the
  same commit to resume after an interruption. Exit 0 is a plain pass, 3 a pass with attributed crash-cap
  escalations, 1 a failure.
- **The crash-point matrix** ([`scripts/crash-matrix.ts`](../scripts/crash-matrix.ts)) needs Postgres and port 4100
  free (stop the Compose bank). Per scenario: a fresh schema, an in-process bank, one job, a worker child process
  with `ROTE_FAULT=<point> ROTE_FAULT_ENABLE=1` that `SIGKILL`s itself at that point, then a clean worker and the
  oracle. The fault flag is refused without the enable flag, so it never fires by accident. CI runs it at 5 s / 2 s
  so a point costs seconds; `--telemetry dead` points every worker's telemetry at a closed port.
- **The mutation check** ([`scripts/mutation-check.ts`](../scripts/mutation-check.ts)) applies each patch in
  `scripts/mutations/`, runs its tests, expects them red, reverts, and checks the tree is exactly as before. A patch
  that no longer applies fails the check, so the mutants cannot rot. Never run it with uncommitted changes in the
  mutated files.
- **Chaos and the circuit breaker.** The standard family fails on any breaker open: kills and freezes are never a
  signal about the capability. The bank-fault families require the outage to open a breaker, and every breaker that
  opened to go open, half-open, closed and end closed. `summary.json` lists every breaker event.
- **The breaker demo** ([`scripts/breaker-demo.ts`](../scripts/breaker-demo.ts)) runs 4 workers on 200 transfers and
  40 member lookups across the three banks, and breaks one bank's transfer page 20 s in: `hard` renames the Transfer
  button (replay fails before Submit), `drift` serves the hostile markup (transfers succeed at confidence 0.5). The
  break stays on until one probe has failed, then goes off. A pure judge
  ([`src/chaos/breakerJudge.ts`](../src/chaos/breakerJudge.ts)) checks that the breaker opened within K + (cap − 1)
  failures, that only probes ran while it was open, that the other banks kept completing, that it closed after the
  break, the oracle, 0 failed transfers, and the per-bank cap. `--no-breaker` is the counterfactual (`ROTE_BREAKER=off`,
  the break held for `--break-for`, 90 s by default), judged only on the oracle and the cap. `--screenshot` brings up
  the observability stack and captures the dashboard while the breaker is open. About 6 minutes; the stack is stopped
  at the end.
- **The load test** ([`scripts/load-test.ts`](../scripts/load-test.ts)) measures throughput with nothing broken.
  - **The matrix.** One warm-up run (4 workers, 40 jobs; in no figure), then 3 passes over 1, 2, 4, 6 and 8
    workers, 200 transfers each. The order is saved up front in `plan.json`.
  - **One run** ([`scripts/load-run.ts`](../scripts/load-run.ts)):
    - It stops the observability stack, resets the queue and the bank's ledger, and turns every bank fault off.
    - It raises the per-bank cap to 8 for the run, then restores it. The cap is the `tenants.max_concurrent` column,
      not an environment variable.
    - It waits until every worker is healthy, then enqueues.
    - Every ~3 s it samples `docker stats`, the Docker VM's `/proc/stat` and `/proc/meminfo`, and the host's free
      memory.
    - When every job is settled it runs the ledger oracle, and writes `run.json` last.
  - **Unattended and resumable,** like chaos-seeds:
    - `--out` is required, and runs of different commits never mix.
    - It refuses a dirty tree, and stops if a run's commit stamp changes mid-matrix. Edit no tracked file while it
      runs.
    - A finished run is skipped; an interrupted one is set aside, never deleted.
    - `--rerun <id>` runs one again.
  - **The report.** `summary.md`, `summary.json` and the chart `throughput.svg` are rewritten after every run.
    `npm run load-report -- --out <dir>` re-renders them from the run folders alone. `summary.md` also lists every
    run in the order it ran, so drift over the hour shows.
  - **Time:** about 65 minutes on the laptop ([the measured matrix](../evidence/proof/load-test/runner-log.jsonl)). It
    never runs the test suite, and it stops everything but Postgres at the end.
  - **The result and its analysis** are in [FLEET_DESIGN](FLEET_DESIGN.md#how-fast-it-goes-the-load-test).

## Operating jobs

- **`GET /jobs/:id?tenant=…`** reports the state, `outcome`, `settled` and `reconcile`. Treat a state as final only
  when `settled` is true ([what each field means](FLEET_DESIGN.md#reading-a-jobs-state)).
- **`npm run jobs -- reverify <jobId>`** hands a "could not tell" `needs_human` job back to verify, fenced on its
  state. It refuses `ambiguous` (two matches need a person) and a `failed` / `crash_limit` job, which never reached
  its intent. `--tenant` restricts it to one tenant's job; `--by` records who asked.
- **`npm run reconcile -- --since 24h`** is the end-of-day batch: it re-reads every job in the window whose
  reconcile was due, whatever the automatic pass did, abandoned reconciles included.
- **`npm run oracle`** judges any set of jobs against the ledger (`--job-ids <file>` for a subset).
- **`npm run breaker -- status [--json]`** lists every circuit breaker: its state, consecutive failures, rolling
  confidence, the jobs it holds and the cooldown left. It exits 1 when any breaker is not closed, so it can gate a
  script.
- **`npm run breaker -- close <capability> --tenant <id> --reason <text>`** closes one breaker by hand, after the page
  is fixed and before its cooldown would let a probe through. The reason is required and stored with the event;
  `--by` records who asked. If a probe is still running, its result later counts as an ordinary signal.

## Observability

`docker compose up -d --build` starts the three tools with the fleet; nothing in the fleet depends on them.

| Tool | URL | What it shows |
| --- | --- | --- |
| Grafana | <http://127.0.0.1:3000> | The "rote fleet" dashboard is the home page, with no login: jobs per minute, latency, queue depth per bank, workers alive, recoveries, the crash budget, the must-be-zero counters, telemetry's own drops, and each circuit breaker's state, failures, rolling confidence and held jobs |
| Jaeger | <http://127.0.0.1:16686> | One trace per job: search service `rote-api`, or open `/trace/<jobs.trace_id>` |
| Prometheus | <http://127.0.0.1:9090> | The raw series and the `rote_workers_alive` recording rule; every worker and the API scraped every 5 s |

- To watch chaos happen: `npm run chaos -- --observability --keep-up`.
- To regenerate the README's two screenshots: `npm run observability-proof -- --seed 1174209424 --jobs 300 --duration 450s`
  (about 10 minutes). A run may produce no job that qualifies for the trace picture; then rerun it with a new seed
  (leave `--seed` out).
- For a clean dashboard, remove Prometheus's data first: `docker compose rm --stop --force --volumes prometheus`.
- Stop everything after: `docker compose stop worker api bank jaeger prometheus grafana`.

## Memory

The builder's laptop has 8 GB, and Docker's VM 3,920 MiB. In the [observability proof run](../evidence/proof/observability/README.md)
(300 transfers, 42 kills) `docker stats` was sampled every 5 s over all 10 containers; the whole stack peaked at
**1,552 MiB**, and nothing was killed for memory.

| Container | Limit | Peak |
| --- | --- | --- |
| 4 workers | 700m each | 217–236 MiB each |
| Grafana | 512m | 412 MiB |
| API | none | 188 MiB |
| Postgres | none | 140 MiB |
| bank | none | 58 MiB |
| Prometheus | 256m | 49 MiB |
| Jaeger | 200m | 31 MiB |

The limits add up to 3,768 MiB with 4 workers, inside the VM, and a config test checks the sum.

## Windows notes

- **Run vitest and `npm test` from PowerShell, not Git Bash.** Under Git Bash every file fails with "Vitest failed
  to find the runner". `powershell -File scripts/npm-test-log.ps1 -Log <file>` keeps a test run's raw log with its
  exit code and wall time.
- **JSON parameters in PowerShell.** Escape the inner double quotes inside a single-quoted string:
  `--params '{\"memberId\":\"10001\"}'`. Plain `'{"memberId":"10001"}'` is mangled on its way to `npx`. Bash needs
  no backslashes.
- **`cp .env.example .env`** works in PowerShell too (`cp` is `Copy-Item`).
- Migrations and the mutation patches are kept LF in every checkout by `.gitattributes`, so `core.autocrlf` cannot
  break their checksums or `git apply`.
