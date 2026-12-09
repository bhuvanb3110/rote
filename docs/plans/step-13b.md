# Step 13b — traces: one trace per job, across attempts and workers (plan, written before building)

Reads `CLAUDE.md`, `docs/REPO_NOTES.md`, `docs/DECISIONS.md` (D61–D66 and their amendments), `docs/plans/step-13.md`
(approved; "Reviewer decisions (2026-11-19)" and "Reviewer decisions on 13a and 12c (2026-12-09)"),
`docs/plans/step-13a.md` and `docs/plans/step-12c.md`. Branch `feat/day3-13b` from `main` at `344f759` (PR #5 merged).

## 0. Already on the branch

| Commit | What |
| --- | --- |
| `69b310b` | step-13.md: the reviewer decisions on 13a and 12c (items 1–11); the baseline on `main`: 73 files, 787/787 |
| `8425a3a` | item 9. CI: `test` on Node 26 (name kept), `unit-node25` → `unit-node22`; D35 amendment. 73 files, 787/787 |
| `be9637e` | item 11. `worker-inspect.json` redacted by an env allowlist; the evidence credential gate in the chaos and Day-1 scripts and in CI; D67. 74 files, 793/793 |

Item 11 found **37** pre-fix `worker-inspect.json` copies, not 36: the 36 REPO_NOTES counted before 12c, plus 12c's own
chaos folder. None is edited.

## 1. Scope (step-13.md section 9's 13b row, after 13a's moves and decision 7)

- **Migration `0009_trace_root.sql`**: `jobs.root_span_id`, and the API's `job.enqueue` span as the trace root.
- **Every span of section 4**, across attempts and workers:
  - `job.dequeue`, `job.attempt`, `browser.acquire` and `capability.step`;
  - `commit.intent`, with the SHA-256-prefixed client idempotency key and the raw `memo_key`;
  - `commit.verify` / `verify.lookup`, `job.recover`, `job.reconcile` / `reconcile.lookup`, `job.complete`;
  - events `lease.lost`, `illegal_transition` and `screenshot.retry`.
- **`job.attempt.recovered`**: a killed worker's attempt, emitted by the recovering worker, `synthesized=true`.
- **The trace test** (section 7 row 4). **Mutant 15.** **The redaction test extended to every new span.**
- **Decision 7's CI job** `crash-matrix-telemetry-dead`, not required.
- Not here (13c): Jaeger, Prometheus and Grafana in Compose, the dashboard, the screenshots and the memory measurement.
  Tests use the in-memory exporter.

## 2. Trace identity

**The root.** Migration 0009 adds `jobs.root_span_id text NULL`, CHECKed as 16 lower-case hex and not all zeros.
- `enqueue` generates it in its one `INSERT … ON CONFLICT` (D19), like `trace_id`. A re-send gets the first row's id.
- The API's `job.enqueue` span **adopts that id** (and the row's `trace_id`) as its own. It is the trace's root span.
- The plan said the other way round: the span "writes its own id there". Choosing the id first keeps rule 8 whole:
  the request path never reads anything back from telemetry, and the row has a root id even when the API's tracing
  is off.
- A deduplicated re-send's `job.enqueue` is a child of the root, with `deduplicated=true`.
- Rows from before 0009 (`root_span_id IS NULL`) keep 13a's synthetic remote parent (reviewer decision 1).

**A dead worker's spans must not be orphans.** A killed worker never ends its `job.attempt`, but its children may
already be exported: `job.dequeue`, `browser.acquire`, the steps, and `commit.intent`.
- **The holder spans get deterministic ids:**
  - `job.attempt` = H("attempt", `trace_id`, fencing token);
  - `commit.verify` and `job.reconcile` = H("phase", `trace_id`, the phase's token);
  - H is a SHA-256 prefix, as in 13a's `syntheticRootSpanId`.
- **Their children are parented to that id from the start**, as a remote parent context. The holder span itself is
  emitted at the end, with its recorded start time.
- **Who emits it: whoever closed the row.**
  - The live holder emits it with the deterministic id only if **its own fenced write closed the row**: T4/T5 for an
    attempt, T7/T8 for a verify phase, R2 for a reconcile.
  - The recovering worker emits it only if **its recovery closed the row `crashed`**, after that transaction
    commits:
    - T6.1/T6.2/T6.4/T6.6 from `running`/`committing`: `job.attempt.recovered`;
    - T6.5/T6.6 from `verifying`: a synthesized `commit.verify`;
    - a reconcile re-claim or R3 that closed a dead reconciler: a synthesized `job.reconcile`.
  - Fencing lets exactly one write close a row, so each deterministic id is emitted at most once.
- **A holder that did not close its row** emits its own view under a fresh id: lease lost (a zombie after
  `docker pause`), `illegal_transition`, or stopped before the write. The span is a child of the root, with the
  outcome `lease_lost` / `illegal_transition` / `not_recorded` and the event `lease.lost` / `illegal_transition`.
- **One known gap:** a kill inside the export window (≤ 500 ms batch) *after* a holder's own closing write. The
  holder span is lost, and nothing synthesizes it because the row is already closed. Its exported children then
  show a missing parent. The crash matrix's `after-complete` point is exactly that kill. This is the cost of "a
  killed worker's spans are lost" (step-13.md section 4), and the evidence and the job's rows still say what
  happened.

**`job.attempt.recovered`** (section 4):
- start = `job_attempts.started_at`; end = the `lease_expires_at` that T6.0 read (both on the database clock, D22);
- attributes `attempt`, `worker_id` (the dead one), `fencing_token` (the dead one), `commit_intent` (bool),
  `transition` (T6.x) and `synthesized=true`.

The SQL changes for this are additive reads only:
- `CLAIM_EXPIRED_SQL` also selects `trace_id`, `root_span_id` and `lease_expires_at`;
- `CLOSE_DEAD_ATTEMPT_SQL` / `CLOSE_DEAD_PHASE_SQL` / `CLOSE_DEAD_RECONCILE_SQL` gain `RETURNING` (the closed row's
  worker, start, intent or reason);
- the reconcile claim columns gain `trace_id`, `root_span_id` and `lease_expires_at`;
- `PICK_JOB_SQL` also returns `COALESCE(not_before, updated_at) AS ready_at`, for `queue_wait_ms`. It goes through
  a new `dequeueWithInfo`; `dequeue` keeps its signature.

No `WHERE`, `SET` or lock changes, so the model (D39) and the mutation patches are untouched.

## 3. The spans (attributes from the per-span allowlist in `names.ts` only)

| Span | Parent | Attributes |
| --- | --- | --- |
| `job.enqueue` | none (root, id = `root_span_id`); a re-send: the root | `job_id`, `tenant`, `capability_id`, `deduplicated` |
| `job.dequeue` | `job.attempt` | `job_id`, `tenant`, `capability_id`, `attempt`, `queue_wait_ms` (lease − `ready_at`) |
| `job.attempt` | root | `attempt`, `worker_id`, `fencing_token`, `outcome` |
| `browser.acquire` | `job.attempt` | `pool_size` (1, D13), `wait_ms` |
| `capability.step` | `job.attempt` (13a: the synthetic root) | as 13a |
| `commit.intent` | `job.attempt` | `idempotency_key` = `sha256:` + 16 hex of the client's key (reviewer decision 3), `memo_key` (raw), `fencing_token`, `result` (`written` / `fenced` / `unknown`) |
| `commit.verify` | root | `phase` (T5 / T6.4 / T6.5 / T6.7), `result` (`already_done` / `not_found` / `ambiguous` / `unavailable`, and `crashed` / `lease_lost` / `stopped` / `illegal_transition` when not decided), `decision` (D43), `outcome`, `worker_id`, `fencing_token`, `synthesized` |
| `verify.lookup` | `commit.verify` | `lookup_index`, `classification`, `count` |
| `job.recover` | root | `transition`, `crashes`, `lease_crashes`, `result` (the action), `worker_id` |
| `job.attempt.recovered` | root | above |
| `job.reconcile` | root | `decision`, `state`, `reconcile_crashes`, `worker_id`, `fencing_token`, `synthesized` |
| `reconcile.lookup` | `job.reconcile` | `classification`, `count` |
| `job.complete` | `job.attempt` (T4) or `commit.verify` (T7) | `outcome`, `state`, `confidence` |

**`confidence` comes from replay, not from a file read.** It lives only in the run's evidence log
(`readRunConfidence`), and reading that in the job path would be awaited I/O for telemetry. Instead, replay's
`run_end` observation gains an optional `confidence`. That is the same pure `computeRunConfidence` the result entry
uses, computed only when `observe` is set. It is an additive D65 amendment; absent, nothing changes. `runJob`
passes it to the worker through the attempt's trace context.

**Not carried by any span:**
- params, amounts or member ids;
- credentials;
- the raw client idempotency key;
- URLs, page text or error messages;
- the memo, except `commit.intent.memo_key`, which the reviewer allowed raw.

Every attribute still passes 13a's value rule (numbers, booleans, `[A-Za-z0-9_.:-]{1,64}`).

**Where they are emitted:** every emission is after the write it describes has committed, by a plain call that is
never awaited:
- `src/worker/loop.ts`: dequeue, attempt, browser, intent, T4's complete;
- `verify.ts`: phase, lookups, T7's complete;
- `recover.ts`: `job.recover` and the synthesized spans;
- `reconcile.ts`;
- `src/catalog/http.ts`: enqueue.

The worker's spans go through `src/worker/telemetryEvents.ts`. `src/telemetry/jobTrace.ts` holds the id functions
and the key digest, and nothing in it imports OpenTelemetry.

**The `Telemetry` seam:** `StartSpanOptions` gains `rootSpanId`, `parentSpanId`, `spanId` and `root`.
- `otel.ts` builds the remote parent context.
- It forces the given ids through a one-shot `IdGenerator`. `Tracer.startSpan` draws ids synchronously, so nothing
  can interleave.
- `SpanRecord` gains the resource's `service.instance.id` and the times, for the tests.

**The API** (`catalog serve --queue`) builds its telemetry from the environment for traces too (`--metrics` still
turns on metrics). `createCatalogApp({ telemetry })` is optional, and without it nothing changes. Compose gives the
API `OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318`, unresolvable until 13c like the workers'.

## 4. Tests

| File | What it proves |
| --- | --- |
| `src/telemetry/telemetry.test.ts` (added cases) | forced span id, root span, explicit parent and synthetic-root fallback; invalid ids ignored |
| `src/telemetry/redaction.test.ts` (extended) | every span name of section 4 has an allowlist; no allowlist names a param, credential, amount or raw key; every span offered the params, credentials, the raw idempotency key and a URL keeps none of them; `idempotency_key` is the digest, never the key |
| `src/worker/spans.db.test.ts` (new, Postgres, **no browser**) | a worker with a fake `runJob` and an in-memory exporter. The success path's spans and parents; the API's `job.enqueue` root; a dead worker after its intent recovered by a second worker (T6.4, a fake lookup, `already_done`): `job.attempt.recovered` with the dead attempt's id, times and attributes; a dead verifier (T6.5, a synthesized `commit.verify`); a lease-lost zombie (a fresh-id `job.attempt`, `lease.lost`, no duplicate id); no credential, param or raw key in any span. **Mutant 15's guard:** with a telemetry whose `flush` never resolves, the commit-intent hook returns at once and `flush` is never called in the job path |
| `src/worker/trace.db.test.ts` (new, **the trace test**, slow project) | one job enqueued **through the API**. Worker 1 runs it in a real browser and "dies" right after Submit (in process: the after-submit fault freezes its database access and drops every span it had not ended, which is what a SIGKILL does). Worker 2 recovers it (T6.4), verifies `already_done` in the bank's history and completes it (T7). ONE trace: every span has the job's `trace_id`; one root (`job.enqueue`, id = `root_span_id`); no orphan; no duplicate span id; both workers' work, the intent, the verify, the lookup and the completion, with the right parents; the redaction check on every span. Then the same with worker 1's spans removed (none exported): still no orphan |
| the 13a equivalence tests (unchanged) | now exercise every new span under off / in-memory / closed port / black hole |
| `src/queue/*` migration tests | 0009 listed; `root_span_id` set at enqueue, kept on a re-send, CHECKed |

**The death model** in the in-process trace test: every span worker 1 ended before the kill counts as exported (the
best case), and none after. The worst case (nothing exported) is asserted too. The worker-process version stays
`crashSubmit.db.test.ts` (13a), whose OTLP receiver now receives the new spans.

**Mutant 15** (`scripts/mutations/15-await-flush-after-commit-intent.patch`): the worker `await`s
`telemetry.flush(2000)` right after `commit.intent`. It is caught by `src/worker/spans.db.test.ts`, which needs
Postgres and no browser, as the mutation-check CI job has. Target **16/16**.

## 5. CI (decision 7)

A new workflow, `.github/workflows/crash-matrix-telemetry-dead.yml`, with one job **`crash-matrix-telemetry-dead`**:
- the matrix exactly as the `crash-matrix` job runs it, plus `--telemetry dead`, then the evidence credential gate
  on its report;
- `on:` a nightly `schedule`, `workflow_dispatch`, and `pull_request` (to `main` / `fleet/**`) with
  `paths: ["src/telemetry/**"]`.

A separate workflow because `on.pull_request.paths` filters a whole workflow, and the path rule must not touch the
required jobs. Not required in branch protection. The required `crash-matrix` job is unchanged (one invocation).

## 6. Proof (`evidence/step-13b/`)

- `npm test` ×3 on the final commit (logs), and the typecheck.
- The crash matrix at 5/2: once normal, once `--telemetry dead`. 23/23 each. Screenshots pruned to the failing
  scenarios plus `after-submit` (decision 6).
- The mutation check: 16/16 (01–16), output to `evidence/step-13b/mutation-check`.
- One standard chaos run (seed 412432443, as in 12, 12c and 13a) on the rebuilt image, with Compose's telemetry on.
  Its `worker-inspect.json` is redacted and its gate line says none found.
- The fleet is stopped after each Docker run. No suite ever runs while it is up.

## 7. Commits (each after a full `npm test`)

1. `docs(step-13b)`: this plan.
2. `feat(db)`: 0009, `root_span_id` at enqueue, schema, migration tests.
3. `feat(telemetry)`: the span seam (parents, forced ids), `jobTrace.ts`, the allowlists, replay's `run_end`
   confidence; unit and redaction tests.
4. `feat(worker,api)`: every span, `job.attempt.recovered`, `spans.db.test.ts`, the API's enqueue span and its
   wiring.
5. `test(trace)`: the trace test.
6. `test(mutation)`: mutant 15.
7. `ci`: the `crash-matrix-telemetry-dead` workflow.
8. `docs`: D68–D69 and amendments (D63 OTLP/JSON, D65 `run_end`, D66 CI), REPO_NOTES, this plan's "Built".
9. `evidence`.

## Built (2026-12-09)

| Commit | What | `npm test` |
| --- | --- | --- |
| `69b310b` | step-13.md: the reviewer decisions on 13a and 12c | baseline on `main`: 73 files, 787/787 |
| `8425a3a` | item 9: CI `test` on Node 26, `unit-node22`; D35 amendment | 73 / 787 |
| `be9637e` | item 11: `worker-inspect.json` redacted; the evidence credential gate (scripts + CI); D67; REPO_NOTES with decision 8's assumptions | 74 / 793 |
| `22b2faa` | this plan | (docs) |
| `6ee0e9b` | 0009, `root_span_id` at enqueue, migration and schema tests | 74 / 794 |
| `c422e0c` | the span seam (parents, forced ids), `jobTrace.ts`, the allowlists, replay's `run_end` confidence; +8 tests | 74 / 802 |
| `913c9e7` | every worker and API span; `job.attempt.recovered`; `spans.db.test.ts` (mutant 15's guard); the API root's test | 75 / 809 (first run red: a load flake in `fleet.test.ts`, `evidence/step-13b/flakes.md`) |
| `67f55d0` | the trace test | 76 / 810 |
| `ee5213e` | mutant 15 | 76 / 810 (with the next commit's file) |
| `7f01bd9` | the `crash-matrix-telemetry-dead` workflow | (the same run) |
| `a7598b5` | D68, D69, amendments, REPO_NOTES, README | the final ×3: 76 / 810 each |
| (evidence) | `evidence/step-13b/` | — |

**The proof** (`evidence/step-13b/README.md`):
- `npm test` ×3: 810/810 each;
- the matrix 23/23 twice (telemetry off, and `--telemetry dead`);
- the mutation check 16/16;
- chaos seed 412432443 PASS (0 DUPLICATE, 0 LOST), with Compose's telemetry on for the workers and now the API.

**Off-plan:**
- **The holder-span rule.** The plan said each attempt and verify starts as a child of the root. Built, the
  holder spans (`job.attempt`, `commit.verify`, `job.reconcile`) have deterministic ids, and the worker or recovery
  whose write closed the row emits them (D68). Without that, a dead worker's exported children would be orphans, and
  the trace test asks for none.
- **The trace test runs in one process** (the in-memory exporter, as instructed), with a modelled death: a frozen pool
  and spans not ended are dropped. The worker-process version is 13a's `crashSubmit.db.test.ts`.
- **`spans.db.test.ts` was added** so that mutant 15's guard needs no browser, as the mutation-check CI job has none.
- **The per-commit test runs ran in a second worktree.** The first attempt at 0009's run tested the wrong tree; it
  was caught by its test count and rerun (`evidence/step-13b/README.md`).
- **Found:** there are 37 pre-fix `worker-inspect.json` copies, not 36 (12c's own). None is edited.
