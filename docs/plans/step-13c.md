# Step 13c — the observability stack and the two proof screenshots (plan, written before building)

Reads `CLAUDE.md`, `docs/REPO_NOTES.md`, `docs/DECISIONS.md` (D61–D69 and their amendments), `docs/plans/step-13.md`
(every reviewer-decision section, including "Reviewer decisions on 13b") and `docs/plans/step-13b.md`. Branch
`feat/day3-13c` from `main` at `76e2990` (PR #6 merged).

## 0. Already on the branch

| Commit | What |
| --- | --- |
| `05914bd` | step-13.md: "Reviewer decisions on 13b" (items 1–5), with decision 2 as corrected while planning (below) |

**Decision 2, corrected.** As first given, it asked for a test that the after-complete case has no orphan spans. It
does have them: a holder's children are exported while it runs (`AttemptSpans.child`, `PhaseSpans.lookup`), and the
holder only after the closing write (`src/worker/loop.ts:358` fires `after-complete` between the two). The reviewer
kept the eager export and asked for three things instead. The test asserts that every orphan is explained by that
window. Each chaos run measures the orphans in Jaeger and fails on one the window doesn't explain. The screenshot
uses a crash-after-Submit job.

## 1. Scope (step-13.md section 9's 13c row, plus the five decisions)

- **Decisions 1–5** (section 2).
- **Jaeger, Prometheus and Grafana in `docker-compose.yml`** (section 3), each pinned by version and digest under
  D61's cooling-off, with memory limits for the 8 GB laptop. They go under a Compose profile only if the measurement
  says so (the 13 review: a profile, not fewer workers).
- **Prometheus scrapes** every worker's `/metrics` and the API's `/metrics` (its DB gauges).
- **Grafana is provisioned from committed JSON.** The dashboard appears on `docker compose up` with no clicks.
  Anonymous read-only, for local demo only.
- **Chaos gains** the stack, a mid-run stop of Jaeger and Prometheus, the orphan measurement and a whole-stack memory
  total (section 4).
- **The two proof screenshots,** made by one committed script (section 5).
- **The README section** "Fleet (Day 3): observability", D-entries, REPO_NOTES.

## 2. The reviewer's decisions on 13b, as built

**1. `rote_recoveries_total{result, kind}`.**
- `kind` is `own_verify` for a verify phase the worker began on its own run (T5, phase label `T5`).
- It is `recovered` for a phase the recovery sweep claimed (T6.4, T6.5, T6.7), and for T6.6's escalation in
  `recordRecovery`. T6.7 resumes a deferred or handed-off verify through the sweep, so it counts as `recovered`. That is
  "who verified it", not "was there a crash".
- `names.ts`: labels `["result", "kind"]`. `SEEDED_LABELS` gains `kind`, and the seeding in `otel.ts` becomes the
  cartesian product of the label sets, so all 6 series exist at 0. Every other counter has one label, so nothing else
  changes.
- Tests:
  - `telemetry.test.ts`: the 6 zero series;
  - `telemetry.db.test.ts`: the deferred scenario's resubmitted count now carries `kind="own_verify"`;
  - a unit test of `recordVerifyDecision`'s kind per phase label, and T6.6's.

**2. The orphan rule** (`src/telemetry/orphans.ts`, pure, no OpenTelemetry import).
- `findOrphans(spans, rootSpanIds)`: a span is an orphan when it has a parent and neither that parent nor the job's
  root is in the trace.
- `explainOrphans(orphans, rows)`: an orphan is **explained** when its missing parent equals `attemptSpanId(trace,
  token)` or `phaseSpanId(trace, token)` of a row that meets all three conditions:
  - it is one of that job's `job_attempts` / `job_verifications` rows, **ended**;
  - its `worker_id` is the orphan's `service.instance.id`;
  - it was **closed by its own holder.** For an attempt, the outcome is not `crashed`, `lease_lost` or
    `illegal_transition`. For a phase, the decision is not `crashed`, `lease_lost`, `illegal_transition` or
    `handed_off`.
  - Anything else is unexplained.
  - `lease_lost` is excluded on purpose. `MARK_LEASE_LOST_SQL` lets a worker close its own row before recovery
    does, and then nothing emits the holder. If that ever orphans a span, the rule flags it as unexplained. It is a
    second gap, not the after-complete one.
- **The test** (`src/worker/spans.db.test.ts`, no browser): a worker whose fault injector "kills" at `after-complete`
  (in process: the injector records the instant and throws). Every span ended before that instant counts as exported:
  13b's best case.
  - The job is `succeeded`. The exported `job.dequeue`, `browser.acquire` and `commit.intent` are orphans, every one
    explained by attempt 1, closed `success` by the same worker. There is no unexplained orphan.
  - The other death cases in the file keep asserting zero orphans.
- **`src/telemetry/orphans.test.ts`** covers the phase variant (T7 closed, then death), and the negative controls: a
  `crashed` row, another worker's row, an open row, a `lease_lost` row and a missing root are all unexplained.
- **Chaos** (section 4) runs the same functions over Jaeger's copy of every job's trace, and adds the timing check.

**3.** The two `onStep` tests (`absent: nothing changes`, `called once per step…`) get `30_000`, like the file's other
full transfers.

**4.** Nothing to build: Compose now has a `jaeger` service, so `http://jaeger:4318` resolves. The comments that call it
unresolvable change.

**5.** `ci.yml`: `crash-matrix` and `mutation-check` move to `node-version: 26`, keeping their job names.
`crash-matrix-telemetry-dead.yml` moves too: D66's amendment defines it as the same matrix as `crash-matrix`, and two
Node versions would make "same" untrue. It is not a required check. The required four are unchanged: `test`, `docker`,
`crash-matrix` and `mutation-check`.

## 3. The stack in Compose

**Images**, each `name:version@sha256:digest`. The digest is the multi-arch index from Docker Hub (2026-12-09). The
cooling-off rule: the tag was last pushed on or before 2026-12-02 (today − 7, D61's `--before` date form).

| Service | Image | Pushed | Held (inside the cooling-off) |
| --- | --- | --- | --- |
| `jaeger` | `jaegertracing/jaeger:2.23.0@sha256:3823829974ccfc2485d2e48b165579091f32295022ae80ca49704e2f4834116e` | 2026-11-05 | none newer |
| `prometheus` | `prom/prometheus:v3.16.0@sha256:e04987641b57704f408e31f6373ba4138ecf27cb4a165d24aabb6c38fddd0f06` | 2026-11-05 | v3.17.0-rc.* (release candidates); v3.13.6/7 are the older LTS line |
| `grafana` | `grafana/grafana:13.3.2@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101` | 2026-11-24 | 13.3.3 and 13.4.0 (2026-12-08), resolvable from 2026-12-16 |

Grafana's major moved since step-13.md (it said 12.x). 13.3 is the current line with patches, and 12.4 is still patched
too. 13 is taken because provisioning by file is unchanged.

**Services** (all `restart: "no"`, like the rest; none is a dependency of the fleet's services: rule 5, startup never
depends on the stack):
- **`jaeger`:**
  - `observability/jaeger/config.yaml`, trimmed from 2.23.0's own `all-in-one.yaml`: OTLP/HTTP on `0.0.0.0:4318`
    (compose network only), the query UI and API on `16686`, published on `127.0.0.1:16686`.
  - In-memory storage, `max_traces: 10000`.
  - No gRPC, Thrift, Zipkin, sampling, MCP, expvar or zpages listeners. Its own metrics are off.
  - `mem_limit: 200m` (idle 15 MiB).
- **`prometheus`:**
  - `observability/prometheus/prometheus.yml`: scrape every 5 s. Job `worker` by `dns_sd_configs` on the name `worker`
    (Compose DNS returns every running replica), port 9464, refresh 5 s. Job `api` on `api:8080`.
  - `rules.yml`: `rote_workers_alive = sum(up{job="worker"}) or vector(0)`. A killed worker drops out of DNS, and a
    paused one fails its scrape: both lower the sum.
  - Retention `2d` / `200MB`. UI on `127.0.0.1:9090`. `mem_limit: 256m` (idle 95 MiB).
- **`grafana`:**
  - `observability/grafana/provisioning/` holds the datasource (`uid: rote-prometheus`, not editable) and the dashboard
    provider. `observability/grafana/dashboards/fleet.json` is the dashboard.
  - **Anonymous `Viewer`**, the login form and basic auth off, and no initial admin user. Nobody can log in, and there
    is no credential to leak. Local demo only: the README says so, and the port is loopback.
  - Plugin preinstall, update checks, analytics and the news feed are off. `127.0.0.1:3000`. `mem_limit: 512m`: Grafana 13 idles at 262 MiB, so 300m left no headroom (measured when the stack first came up).

**The dashboard**, "rote fleet". The brief's panels come first, then the ones the reviewer listed:

| Panel | Query |
| --- | --- |
| Jobs per minute, by outcome | `sum by (outcome) (rate(rote_jobs_completed_total[1m])) * 60` |
| Job duration p95 and p50 | `histogram_quantile(0.95 / 0.5, sum by (le) (rate(rote_job_duration_seconds_bucket[2m])))` |
| Queue depth per bank | `rote_queue_depth` by `tenant` |
| Workers alive | `rote_workers_alive`, against `count(up{job="worker"})` |
| Recoveries by result and kind (last 5 min) | `sum by (result, kind) (increase(rote_recoveries_total[5m]))` |
| Breaker state | `rote_breaker_state`; its description says it is always closed until Day 4 |
| Crash budget in use | `rote_jobs_crashes_sum`, and `sum by (kind) (increase(rote_worker_crashes_total[5m]))` |
| Duplicates detected | `sum(increase(rote_duplicates_detected_total[$__range]))`: must read 0 |
| Illegal transitions | same, `rote_illegal_transitions_total`: must read 0 |
| Reconcile abandoned | same, `rote_reconcile_abandoned_total` |
| Telemetry drops and errors, by kind | `sum by (kind) (increase(rote_telemetry_errors_total[5m]))` |
| Screenshot retries, job retries, contexts in use | the three worker counters/gauges |

The counters die with a killed worker, so every counter panel uses `rate`/`increase`, which handle resets. The
dashboard's description repeats the README's rule: these panels are for watching, and the evidence comes from the
oracle.

**Memory.** Limits: 4 × 700m (workers) + 200m + 256m + 512m = 3 768 MiB against the VM's 3 920 MiB (the config test checks the sum). Postgres, the bank and the API
have no limit, as today. The measurement is in a chaos run with the full stack and 4 workers. It takes `docker stats`
every 5 s, records each container's peak and the **sum over all `rote-*` containers at each sample** (its peak is the
number), and checks `OOMKilled` on every container. The pass criterion is step-13.md section 6's: no OOM, and a total
peak under 3.2 GiB. **If it fails:** the three services move under `profiles: ["observability"]`, the README says
`docker compose --profile observability up`, and the deviation gets its D-entry.

## 4. Chaos (additive flags; the defaults are unchanged)

- **`--observability`:** brings up `jaeger prometheus grafana` with the fleet (`--profile observability` is passed too,
  harmless without a profile). Jaeger's UI must answer before the first enqueue, so the API's root spans are not lost.
  At the end the three are stopped with the rest, unless `--keep-up`.
- **`--stop-telemetry-at <duration>`** (needs `--observability`): `docker compose stop jaeger prometheus` at t0 + the
  duration, logged as an event. Grafana stays up and shows no data.
  - The run reports how many `telemetry: degraded` warnings the workers and the API logged after the stop. That is
    proof the collector really went away.
- **The orphan measurement** (`--observability`, Jaeger up for the whole run). After the drain, plus 3 s for the last
  batches:
  - Every job's trace is read from Jaeger (`GET /api/traces/<trace_id>`), and `findOrphans` / `explainOrphans` from
    section 2 are run over it.
  - **The after-complete timing check:** each explained orphan's holder must have been killed in the window. There
    must be a `kill` event of the row's worker's replica (worker id = container hostname + `-…`) whose
    `[issuedAt, returnedAt]` overlaps `[ended_at, ended_at + 3 s]`. `ended_at` is moved to the host clock by the
    database clock offset measured at the start (`SELECT now()`).
  - The report gives the count, the job ids, and each orphan's span name and explanation. It also says whether the
    root was found, and how many traces Jaeger did not have.
  - **An unexplained orphan, or one without its kill, is a family-judge problem: `RESULT: FAIL`.** A job with no trace
    at all fails too.
  - **Not measured** (said so, never passed silently) when Jaeger was stopped mid-run (its in-memory store goes with
    it) or when the run had no `--observability`.
- **Kill events gain `issuedAt` / `returnedAt`.** They are additive fields in `events.jsonl`.
- **Memory:** the whole-stack sample total above, and `OOMKilled` for every `rote-*` container, not only the workers.
  An OOM anywhere fails the run, as D9 already does for workers.
- `summary.json` gains `observability: { up, stoppedAtMs, orphans: {measured, count, explained, unexplained, jobs},
  memory: {peakTotalMiB, vmMemTotalMiB}, degradedAfterStop }`. These fields are optional, and `chaos-seeds` ignores
  them.

## 5. The two proof screenshots: `scripts/observability-proof.ts`

`npm run observability-proof -- --seed <n> --out evidence/step-13c/<dir>`, Playwright's Chromium (159, the repo's
1.65.1), headless:
1. It brings the stack up and waits for Grafana (`/api/health`), Prometheus (`/-/ready`) and Jaeger's UI.
2. It runs `npm run chaos -- --seed <n> --observability --keep-up --out <dir>/chaos` as a child process: the canonical
   run.
3. **The dashboard, during the run.** It polls Prometheus every 5 s until both conditions hold in the run's window:
   - `min_over_time(rote_workers_alive[<since start>]) < 4` (a kill showed);
   - `sum(increase(rote_recoveries_total[<since start>])) >= 1` (a recovery showed).

   Then it screenshots `/d/rote-fleet?from=<run start − 1 min>&to=now&kiosk`, once every panel has loaded:
   `dashboard-during-chaos.png`.
   - The query answers it acted on are saved beside it (`dashboard-queries.json`), so the dips and the rise are numbers,
     not a reading of the picture.
   - If the conditions never hold before the chaos child exits, the script fails. Nothing is taken by hand.
4. **The trace, after the run.** It reads the run's own `jobs.json`, `attempts.json`, `verifications.json`,
   `ledger.json` and `events.jsonl`. **The job must have:**
   - attempt 1 `crashed`, with `commit_intent_at` set, by worker A;
   - a kill of A's replica that held it;
   - a T6.4 phase (`lease_expired_in_committing`) by worker B ≠ A with decision `already_done`;
   - the job `succeeded` / `already_done`, with no attempt after 1 (no resubmit);
   - exactly 1 ledger row for its `memo_key`;
   - a Jaeger trace with the root, `job.attempt.recovered` (A, `commit_intent=true`, synthesized), B's `job.recover`,
     `commit.verify` (`already_done`), lookup(s) and `job.complete`, and **no orphan**.

   Among the jobs that qualify, the rank is: A's `capability.step` with `irreversible=true` present (the Submit shows),
   then more of A's spans, then the job id. It opens `/trace/<trace_id>`, expands the recovered attempt and the
   verify, and saves `trace-recovered-job.png`, the trace JSON from Jaeger's API, the job's rows and `pick.json` (every
   candidate and why it was or wasn't picked).
   - No qualifying job means a non-zero exit. The run is then repeated with a new drawn seed, recorded.
5. **The credential gate** runs on everything it writes, the screenshots included:
   - each page's text (`document.body.innerText`) is checked for the `.env.example` values before its screenshot is
     saved;
   - each PNG's text chunks are checked (Playwright writes none, which is checked rather than assumed);
   - `screenshots.json` holds each image's alt text, checked, and the README uses the same text;
   - `evidenceCredentialGate` runs on the whole output folder.
6. It stops the whole stack: the 8 GB laptop.

**The mid-run stop run** is plain chaos: `npm run chaos -- --seed <same> --observability --stop-telemetry-at 75s --out
…`. It must PASS the oracle and the family judge, with its orphans "not measured".

## 6. Tests

| File | What |
| --- | --- |
| `src/telemetry/telemetry.test.ts` (changed) | the six `rote_recoveries_total{result,kind}` zero series |
| `src/worker/telemetryEvents.test.ts` (new, unit) | `kind` per phase label (T5 → `own_verify`; T6.4/T6.5/T6.7 → `recovered`), T6.6 → `recovered` |
| `src/worker/telemetry.db.test.ts` (changed) | the deferred scenario's count with its `kind` |
| `src/telemetry/orphans.test.ts` (new, unit) | `findOrphans` / `explainOrphans` (section 2): explained cases and negative controls |
| `src/worker/spans.db.test.ts` (added case) | the after-complete death: orphans exist, every one explained, none unexplained |
| `src/replay/fleet.test.ts` (changed) | the two `onStep` timeouts |
| `scripts/lib/observabilityConfig.test.ts` (new, unit) | the committed config. The dashboard JSON parses; every query names only metrics from `names.ts` (or `up`) and every panel of section 3 is there; the datasource uid matches. Each of the three images is `name:version@sha256:<64 hex>` and on loopback; Grafana is anonymous `Viewer` with login off. The recording rule's name is `names.ts`'s `rote_workers_alive`. No `.env.example` credential value is anywhere under `observability/`. No YAML parser is added: the YAML files are read as text |
| `scripts/lib/jaeger.test.ts` (new, unit) | Jaeger's trace JSON → spans with `service.instance.id`; the kill-window check, with the clock offset |
| `scripts/lib/proofPick.test.ts` (new, unit) | the screenshot job picker: qualifies / rejects on each rule of section 5, and the ranking |

## 7. Proof (`evidence/step-13c/`)

- `npm test` ×3 on the final commit (logs), and the typecheck.
- The crash matrix at 5/2. PNGs are pruned to the failing scenarios plus `after-submit`.
- The `crash-matrix-telemetry-dead` workflow once by `workflow_dispatch` on the branch. Its run id and verdict go in the
  evidence README.
- The mutation check: all caught (16/16), output to `evidence/step-13c/mutation-check`.
- **The canonical run** (`observability-proof`): chaos PASS with the stack up from the start, the orphan count, memory
  peaks and total, and the two screenshots.
- **The stop run:** the same seed, Jaeger and Prometheus stopped at 75 s, PASS.
- `npm audit`: 0.
- Every Docker run ends with the stack stopped. No suite ever runs while a fleet is up, and nothing CPU-heavy runs in the
  main checkout during a suite (13b's flake).

## 8. Commits (each code commit after a full `npm test`, in the second worktree)

1. `docs(step-13c)`: this plan.
2. `feat(telemetry)`: decision 1, the `kind` label.
3. `test(replay)`: decision 3, the `onStep` timeouts.
4. `ci`: decision 5, Node 26.
5. `test(trace)`: decision 2, `orphans.ts`, its unit test, and the after-complete case.
6. `feat(observability)`: the three services, their config, the dashboard, the config test.
7. `feat(chaos)`: `--observability`, `--stop-telemetry-at`, the orphan measurement, the memory total.
8. `feat(scripts)`: `observability-proof.ts` and its picker.
9. `docs`: D70–D72 and the amendments (D35, D64, D68), REPO_NOTES, README, this plan's "Built".
10. `evidence(step-13c)`.

## 9. Risks

- **Memory.** 1.9 GB of the host's 7.65 GB was free when this was written, and the Docker VM has 3.83 GiB. The
  measurement decides the profile. The fleet is stopped between runs.
- **No qualifying job in the canonical run.** 13b's run of the same seed had 1 `already_done` among 15 kills. Chaos
  interleaving is not deterministic (D33), so the fallback is a new seed, never a hand-picked job.
- **Jaeger's UI markup** decides the selectors used to expand spans. If a selector fails, the screenshot step fails; it
  never saves a half-loaded page.

## Built (2026-12-09)

| Commit | What | `npm test` |
| --- | --- | --- |
| (`main`, `76e2990`) | baseline | 76 files, 810/810 |
| `05914bd` | step-13.md: reviewer decisions on 13b (decision 2 corrected the same day) | (docs) |
| `7162dbf` | this plan | (docs) |
| `69018e1` | decision 1: `rote_recoveries_total{result, kind}`; D64 amendment's code | 77 / 815 |
| `06fee3c` | decision 3: the two `onStep` tests get 30 s | 77 / 815 (with the next commit) |
| `7ed6848` | decision 5: crash-matrix, mutation-check (and telemetry-dead) on Node 26 | (the same run) |
| `fe53e21` | decision 2 as corrected: `orphans.ts`, its test, the after-complete case in `spans.db.test.ts` | 78 / 829 |
| `a6748c3` | Jaeger, Prometheus, Grafana; the config and dashboard; the config test | 79 / 841 |
| `5f44e09` | chaos: `--observability`, `--stop-telemetry-at`, the orphan measurement, the memory total | 80 / 856 |
| `526afd9` | `observability-proof`, the picker, PNG text chunks | 82 / 880 |
| `78c831a` | fix: the trace screenshot shows the verify's children | 82 / 880 |
| `c4e0bbe` | fix: the proof recreates the stack; the breaker tile's empty text | 82 / 880 |
| `81b7437` | fix: the proof removes the anonymous volumes and checks Prometheus is empty | 82 / 880 |
| (docs commit) | D70–D72, the amendments, REPO_NOTES, README, this section | the final ×3: see `evidence/step-13c/README.md` |
| (evidence) | `evidence/step-13c/` | — |

**Off-plan:**
- **Memory limits.** The plan said 300m for each of the three. Grafana 13 idles at 262 MiB and peaked at 406 MiB with
  the dashboard open, so its limit is 512m. Jaeger has 200m and Prometheus 256m. The sum with 4 workers (3 768 MiB)
  is still inside the VM, and the config test checks it.
- **No profile:** the whole stack peaked at 1 504 MiB in the canonical run (at most 1 543 MiB in any 100-job run).
- **The trace job's "B" is any other worker process.** Worker ids are the fleet's identity. In attempt 4, B was the
  restarted process on A's own replica; in the canonical run, B is on another replica.
- **Five proof attempts** (D72): no qualifying job; the trace image clipped; the dashboard stale twice (Prometheus's
  anonymous volume); then the canonical run. Each attempt's records are kept, along with the failing images.
- **Jaeger 2.23 dropped `/api/services`.** Nothing here needs it: the harnesses read `/api/traces/<id>`.
- **`tsconfig.json` (the image's build) has no DOM types,** but `tsconfig.typecheck.json` does. A `document` in a
  script passed the typecheck and broke `docker compose up --build`. It is fixed, and noted in REPO_NOTES.