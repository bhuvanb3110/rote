# Evidence index

Each folder is a real, unedited run of `rote` against the mock back-office app — never hand
authored or fabricated. `run.jsonl` is the append-only, per-turn log; `step-NNN.png` are the
screenshots captured at each turn. Sensitive fields (passwords, etc.) are recorded as
`[REDACTED]` — see `src/safety/redact.ts`. All member/account data is fake seed data from
`mock-app/data.ts`, not real records.

Every entry below is one run, flat inside its own folder, with one exception:
`confidence-approval-gate/` is a *sequence* of 5 real, separately-invoked runs (numbered
subfolders, `01-`…`05-`), because the story it demonstrates — a capability earning approval over
several runs — can't be told from a single `run.jsonl`.

| Folder | Scenario | What to look for |
|---|---|---|
| [`discovery-member-lookup/`](discovery-member-lookup/) | An LLM discovery run (`npm run discover`) that explores the mock app live and compiles the result into `artifacts/member-lookup.json`. | `model_call` entries (the only kind that proves the LLM was actually driving, turn by turn) interleaved with `action`/`checkpoint` entries, ending in an `output` entry recording the discovered `savingsBalance`. |
| [`replay-success/`](replay-success/) | Deterministic replay (no LLM) of `member-lookup.json` for member `10001` — the happy path. | No `model_call` entries at all (replay never calls the LLM). A `checkpoint` entry confirming the post-login state, then a final `result: {status:"success"}` — cross-check the CLI's `savingsBalance` output against the corresponding screenshot. |
| [`replay-business-outcome/`](replay-business-outcome/) | Same replay, member `99999` (doesn't exist). | A `business_outcome` entry with `code: "NO_SUCH_MEMBER"` — a normal, recognized outcome the artifact was compiled to detect, not a crash or an `unexpected-state` failure. Ends `result: {status:"business_outcome"}`. |
| [`escalation-handoff/`](escalation-handoff/) | `operator` CLI run of `open-sub-account-confirmed.json`: replay pauses at a risky, irreversible "Confirm" step, a human takes over the *same* live browser session, resolves it, and hands back. | `blocked` (why replay paused) → `escalation_raised` (screenshot + reason at the pause point) → `escalation_resumed`, ~4 minutes later per the timestamps, with the human's own `note: "manually confirmed sub-account creation"` and distinct before/after screenshots → `result: {status:"success"}`, proving replay resumed and completed in the same session rather than restarting. |
| [`replay-tenant-b/`](replay-tenant-b/) | `replay --tenant tenant-b` of the SAME `member-lookup.json` used in `replay-success/`, against a second tenant with relabeled controls ("Find Member" instead of "Search," "Savings Balance" instead of "Current Savings Balance") — see [mock-app/README.md](../../mock-app/README.md). | Two `drift` entries: `step-05 expectedStrategy: "roleName"` → `actualStrategy: "css"` (the Search button's role-based lookup failed, a css fallback caught it) and `step-06 expectedStrategy: "labelText"` → `actualStrategy: "tableCell"` (the old balance label no longer resolves). Ends `result: {status:"success"}` with the same `savingsBalance: "$4532.10"` as `replay-success/` — one base artifact, two tenants, no re-recording. |
| [`replay-hostile-tenant/`](replay-hostile-tenant/) | `replay --tenant tenant-c` of `member-lookup.json` against a deliberately hostile-DOM tenant (no ARIA roles, no `<label for>` association, no `<table>` for the balance — see [mock-app/README.md](../../mock-app/README.md)). | Six `drift` entries, one per step — `step-01` through `step-05` show `expectedStrategy: "roleName"` → `actualStrategy: "textAnchor"` (every button/field lost its role/label but was still findable by its own visible text); `step-06` shows `expectedStrategy: "tableCell"` → `actualStrategy: "css"` (the balance has no table at all, so the chain bottoms out at the last-resort strategy). Ends `result: {status:"success"}` with the same `savingsBalance: "$4532.10"` as `replay-success/` — proof the ranked fallback chain, not the top strategy, is what makes replay work here. |
| [`catalog-agent-invoke/`](catalog-agent-invoke/) | `npx tsx examples/agent-demo.ts` (`npm run demo:agent`) — an agent-style caller does a real `GET /capabilities`, picks "Member Lookup" by name, then `POST /capabilities/member-lookup/invoke`s it with typed args, all over HTTP through `src/catalog/http.ts`, not a direct function call. | `demo-output.txt` is the actual terminal transcript: the capability listing, the chosen tool's `inputSchema`, then `POST .../invoke -> status 200` with the returned `ReplayResult` JSON. Cross-check it against this folder's own `run.jsonl`/screenshots — same run, same `savingsBalance: "$4532.10"`, proving the HTTP invoke drove the exact same `runReplay` path as every other entry here, not a special code path. |
| [`transfer-replay/`](transfer-replay/) | **Artifacts at 1.0.0** (Step 3; kept as history, see `transfer-replay-1.1.0/` for the current version). `npm run evidence:transfer` (`scripts/evidence-transfer-replay.ts`): on tenants a, b and c, `invokeCapability` replays `transfer` (10001 → 10002, $12.34, memo `rote-evidence-<tenant>`, `approveRisky`) then `transfer-history-lookup` for the same memo, approved via the committed `status/` files (no `approveUnattended`). The script then reads the mock bank's ledger and checks it. | `check.txt` ends `RESULT: PASS`: exactly 3 ledger rows, no duplicate memo, `confirmationRef` equal to each tenant's ledger row id (`TXN-000001..3`), every lookup `matchingCount: "1"`. `ledger.json` is the raw `/control/ledger` dump; `results.json` / `output.txt` the six `ReplayResult`s. `runs/05-transfer-tenant-c/` has 12 `drift` entries (11 × `roleName→textAnchor`, step-12 `tableCell→css`), tenant-b none (its step-05 override matches first). |
| [`transfer-replay-1.1.0/`](transfer-replay-1.1.0/) | The same script and checks for **transfer 1.1.0 / transfer-history-lookup 1.1.0** (Step 4's scoped recognizers), run `npm run evidence:transfer -- --pre-approval` in fleet Step 5. Approvals are bound to the artifact version (docs/DECISIONS.md D15) and the committed approvals were for 1.0.0, so this run passed `approveUnattended` with a throwaway `statusDir` (committed `status/` neither used by the gate nor written). It is the basis the 1.1.0 re-approval cites. | `approval.txt`: the gate on the committed `status/` before the run, both `allowed=false -- … approved for 1.0.0, artifact is 1.1.0; re-approve`. `check.txt` ends `RESULT: PASS` with the same 14 checks as `transfer-replay/` (3 rows, `TXN-000001..3`, every lookup `matchingCount: "1"`). |
| [`screenshot-flake-fix/`](screenshot-flake-fix/) | Not a replay run: the result lines of 10 back-to-back `npm test` runs after the D8 screenshot retry in `WebSurface.perceive()`. | `npm-test-x10.txt`: every run `16 passed`, `128 passed`, and zero `FAIL` / `Unable to capture screenshot` lines across all 10 full logs. |
| [`step-04-replay-fleet/`](step-04-replay-fleet/) | Not a replay run: fleet Step 4 (`runReplay` options `browser`, `onIrreversible`, `signal`, the post-irreversible rules, `invokeCapability` pass-through). Test output only. Every Step 4 test that claims a row count reads the mock bank's `/control/ledger`. | `npm-test-x3.txt`: 3 back-to-back full runs, each `19 passed`, `183 passed`, zero `FAIL` and zero `Unable to capture screenshot` lines. `failing-first.txt`: the "transient right after Submit" test against the old rules (`success`, 1 row, `recover` at step-11, i.e. the reload re-posted). `step-04-tests-verbose.txt`: the 28 Step 4 tests by name, all passing. |
| [`step-05-queue/`](step-05-queue/) | Not a replay run: fleet Step 5, the Postgres job queue. `npm run evidence:queue` (`scripts/evidence-queue.ts`) against the Compose Postgres: the real `migrate()` on the app database, then, in a fresh schema at the real dev cap (2 per tenant), same-key enqueue under concurrency, per-tenant keys, credentials rejected, 300 jobs drained by 16 dequeue loops, and the starvation case. Also the Docker check, the no-Postgres loud failure, `db:migrate`, the flake log and the 3 full `npm test` runs. | `check.txt` ends `RESULT: PASS` (12 checks): 25/25 same-key rounds → 1 job; 300 distinct ids, all `fencing_token` 1 / `attempt` 1, max active per tenant 2 (reached, never exceeded). `environment.txt` / `docker-check.txt`: `docker compose ps`, healthy, the `postgres:17` digest. `loud-failure-no-postgres.txt`: Postgres stopped → the DB file fails with `PostgresUnreachableError`, exit 1. `flakes.md`: one flake (13 browser tests, once, right after the container start). `npm-test-x3.txt`: the three final full runs. |
| [`confidence-approval-gate/`](confidence-approval-gate/) | A real, 5-step CLI sequence against a fresh throwaway capability (`confidence-demo`, deleted after curation — see Provenance): refused unattended while in `draft`, three `--approve-unattended` runs that auto-promote it, then a final run with **no** flag at all. | `01-refused-draft/run.jsonl` has only a `blocked` entry + `result: {status:"needs_human"}` and **no screenshots** — proof the gate refuses before any browser launches. `sequence-output.txt` shows all 5 real commands and their output side by side, including `status/confidence-demo.json`'s content right after run 3, `approvalStatus: "approved"`. `05-approved-unattended/` then succeeds with no `--approve-unattended` flag — the contrast with step 1 is the whole point. |
| [`step-07/`](step-07/) | Not a replay run: fleet Step 7. Every full `npm test` log of the step (raw, with exit code and wall time), the D30 override-digest backfill, the flake record, and [`flake-cap/`](step-07/flake-cap/) (D31: the browser-test cap measured at 2/3/4, 10 proof runs, an interleaved before/after A/B). | `approval-override-backfill.txt` ends `RESULT: PASS`. `flake-cap/README.md`: 10/10 runs 378/378, A/B 94.3 s → 84.4 s. `flakes.md`: the `ERR_UNSAFE_PORT` run (port 2049) and the Git Bash runner error, both kept. |
| [`fleet-day1-exit-oracle/`](fleet-day1-exit-oracle/) | The Day-1 exit (100 transfer jobs, 4 workers) re-run once after its ledger checks moved onto the shared oracle (D32). | `check.txt` ends `RESULT: PASS`, with the oracle report (`ok=100`, every failing verdict 0) above it; `oracle.json`. |
| [`crash-matrix/before-day2/`](crash-matrix/before-day2/) | **Expected to fail.** The crash-point matrix (D34): a worker SIGKILLs itself at each of 16 transfer boundaries, then a clean worker and the oracle. No recovery exists yet. | `matrix.md`: every fault fired; 15 points LOST (1 ledger row from `after-submit` on), `after-complete` ok; `RESULT: FAIL`. README explains. |
| [`chaos/before-day2/`](chaos/before-day2/) | **Expected to fail.** The seeded chaos harness (D33), seed 2024306878: 100 jobs, 4 workers, 15 kills with restarts, one 45 s pause. | `check.txt`: 61 ok, 39 LOST (one after commit), 0 duplicates, `RESULT: FAIL`. README: why 0 duplicates proves nothing before Day 2. |
| [`crash-matrix/ci-linux-before-day2/`](crash-matrix/ci-linux-before-day2/) | The first run of CI's report-only crash-matrix job (Linux, real signals), on pre-Step-8 code. | `matrix.md`: 1/16, the fault worker `signal SIGKILL` at every point. |
| [`crash-matrix/step-08/`](crash-matrix/step-08/) | Step 8: the crash-point matrix with an **Expected** column (D40), lease 5 s / heartbeat 2 s. | `matrix.md`: **16/16**, `RESULT: PASS`. Before the intent: requeued, attempt 2, 1 row; after it: `needs_human`, 0 or 1 row (the Step 8 interim). |
| [`crash-matrix/ci-linux-step-08/`](crash-matrix/ci-linux-step-08/) | The same matrix in CI on Linux (report-only job), on the Step 8 head. | `matrix.md`: **16/16**, `signal SIGKILL` at every point. |
| [`chaos/step-08-seed-848183018/`](chaos/step-08-seed-848183018/) | Step 8: the same chaos harness, seed 848183018, 18 kills and a 45 s pause, against the 30 s lease, 10 s heartbeat, fenced intent and recovery. | `check.txt`: **ok=100, 0 LOST, 0 duplicates, `RESULT: PASS`**; 10 × T6.1, 1 × T6.3; the paused worker's heartbeat aborted it on waking (README traces it). |
| [`step-08/`](step-08/) | Fleet Step 8: every full `npm test` log (raw, exit code and wall time) and the CI action-pin check. | `ci-action-pins.md`: 0 annotations after the pins (the Node 20 warning is gone). |
| [`transfer-history-lookup-1.2.0/`](transfer-history-lookup-1.2.0/) | Step 9: `npm run evidence:transfer` for **lookup 1.2.0** (`firstMatchRef`, `BANK_UNAVAILABLE`, D42), the basis of its re-approval with the three override digests. | `check.txt` ends `RESULT: PASS` (26 checks): count and `firstMatchRef` = the ledger row on every tenant, 0 matches, 2 matches, a 60 s history lag hiding the row, the 503 page as `BANK_UNAVAILABLE` on every tenant. |
| [`crash-matrix/step-09/`](crash-matrix/step-09/) | Step 9: the crash-point matrix against the Step 9 expectations, plus the 7 two-fault recovery scenarios (a worker dies at X, the recovering worker at Y). | `matrix.md`: **23/23**, `RESULT: PASS`, 1 row everywhere. After the intent every point is verified: `[0, 0]` → resubmitted (attempt 2) or `[1]` → `already_done` (attempt 1). The **Verify phases** column shows `crashed` then the decision for a killed verifier. |
| [`crash-matrix/ci-linux-step-09/`](crash-matrix/ci-linux-step-09/) | The same Step 9 matrix in CI on Linux (report-only job), on the Step 9 head `c303ec9`. | `matrix.md`: **23/23**, `RESULT: PASS`, `signal SIGKILL` at every fault, the two-fault scenarios' second faults included. |
| [`settle-vs-history-lag/`](../proof/settle-vs-history-lag/) | Step 9, reviewer addition 4: the verify settle period vs a lagging bank history (`/control/history-lag`), after a crash and with the verify starting at once (T5). | `summary.md`: `RESULT: PASS`, six runs, each consistent with its own measured lookup timing. `[0, 1]` rescued by the settle; a lag past lookup #2 → `[0, 0]` → **2 rows, DUPLICATE** (expected; it demonstrates the rule). README: **the settle period must exceed the history lag** (D47), and why the plan's crash-path predictions shifted by a lease. |
| [`verify-bank-outage-30s/`](../proof/verify-bank-outage-30s/) | Step 9, reviewer addition 5: the bank down for 30 s while four jobs killed after Submit / after the intent are verified. | `summary.md`: `RESULT: PASS`. Every job deferred 3 times (4 phases, past the dead-phase cap, which deferrals don't count) and was decided 13–21 s after the bank came back; none escalated; oracle `ok=4`. |
| [`chaos/step-09-seed-14449393/`](chaos/step-09-seed-14449393/) | Step 9: the chaos harness, seed 14449393, 14 kills and a 45 s pause, against verify. | `check.txt`: **ok=100, 0 LOST, 0 duplicates, 0 `needs_human`, `RESULT: PASS`**; `T6.1 requeue x9`, `T6.4 verify x3` (all `already_done [1]`); the paused worker's heartbeat aborted it 0.18 s after waking. No kill landed between intent and click, so no resubmit this seed (README). |
| [`step-09/`](step-09/) | Fleet Step 9: every full `npm test` log (raw, exit code and wall time) and the property tests' mutation check. | `mutation-check-property-tests.txt`: four planted bugs, each caught by the property tests, each reverted. |
| [`step-10/`](step-10/) | Fleet Step 10a: every full `npm test` log (raw, exit code and wall time), the slow-project A/B and timelines (`slow-project/`), and `flakes.md`. | `slow-project/README.md`: overlapping the slow files with unit-db was no faster (mean 185.2 s both ways) and failed 6 tests under load, so they share the browser pool in one longest-first queue (D48). `flakes.md`: two load flakes, each rerun and fixed at its cause. |
| [`zombie-window-limit/`](../proof/zombie-window-limit/) | Step 10a (D52): a worker frozen after its intent (the `stall-after-intent` fault, heartbeat suspended) wakes after another worker verified `[0, 0]`, resubmitted and succeeded. | `summary.md`: **RESULT: PASS (the duplicate happened, and it was detected)**. From the zombie's intent: verify `[0, 0]` → resubmitted +14.3 s, attempt 2's row +16.0 s, the zombie's row +30.1 s (2 rows, DUPLICATE), the reconcile at +36.5 s reads 2 → `needs_human` / `duplicate_suspected`, `duplicates_detected_total = 1`. README: the window is not closed, it is made loud; the limit that remains. |
| [`mutation-check/`](mutation-check/) | Step 10a (D54), extended in 10b: `npm run mutation-check`, twelve planted bugs (Steps 8–10b) as patches in `scripts/mutations/`; re-run on the final Step 10b code. | `report.md`: **12/12 caught**, `RESULT: PASS`, every revert clean; the failing tests are named per mutant in `check.txt`. `ci-linux/`: CI run 44425004620 on `9d38bb2` (the 10b code), **12/12**, the whole `mutation-check-report` artifact copied byte for byte (GitHub deletes it after 90 days; it replaced the 10a copy, 8/8, in Step 11); CI runs all twelve on every push. |
| [`crash-matrix/step-10a/`](crash-matrix/step-10a/) | Step 10a: the crash-point matrix at 5 s / 2 s against `--expect step-10` (Step 9's outcomes, drained until settled, the resubmit paths reconciled). | `matrix.md`: **23/23**, `RESULT: PASS`, 1 row everywhere; `before-submit` and the three `before-submit>verify-*` scenarios: resubmitted `[0, 0]` → attempt 2 → `reconcile:reconciled[1]`; no other reconcile due. `../ci-linux-step-10a/`: the same 23/23 in CI with a real `signal SIGKILL` at every fault. |
| [`step-10/verify-scenarios/`](step-10/verify-scenarios/) | Step 10a: `verify-scenarios --family lag` and `--family outage` re-run on the 10a code (drained until settled). | `lag/summary.md` and `outage/summary.md`: both **RESULT: PASS**. Lag: the same verify outcomes as Step 9, and the three `[0, 0]` duplicates now end `needs_human` / `duplicate_suspected` (the reconcile pass, D47's backstop). Outage: every verify deferred 3 times and decided after the outage; the two resubmitted jobs reconciled `[1]`; oracle ok=4. |
| [`chaos/bank-fault-only-seed-2130356189/`](chaos/bank-fault-only-seed-2130356189/) | Step 10b (D56): the `bank-fault-only` family, seed 2130356189: 100 jobs, the bank down 30 s and slow (2 s per request) 60 s, no kills. On `3c2426e`, before D57. | `check.txt`: **RESULT: PASS**, 100/100 succeeded, 0 failed; 110 attempts requeued with the backoff; one verify deferred through the outage, resubmitted, reconciled `[1]`. |
| [`chaos/bank-fault-kills-seed-41379566/`](../proof/bank-fault-kills-seed-41379566/) | **Expected to fail, kept as it finished.** Step 10b: the `bank-fault-kills` family, seed 41379566: the outage and the slow period plus 16 kills and the 45 s pause, on `3c2426e`. | `check.txt`: **RESULT: FAIL**: 0 duplicates, 0 lost, 0 needs_human, but **2 jobs failed** with 0 rows: kills and one outage failure used up their 3 attempts. `README.md`: why, what changed (D57), and the before / after. |
| [`chaos/bank-fault-kills-seed-41379566-after-d57/`](../proof/bank-fault-kills-seed-41379566-after-fix/) | The same seed (the same schedule) on the D57 code `90009c0`: crashes stop using attempts. | `check.txt`: **RESULT: PASS**, 100/100 succeeded, 0 failed, 0 duplicates, 0 lost; `crash budget (D57)`: 15 crashes on 12 jobs, 3 jobs leased past `max_attempts`, two with exactly the histories that failed before (now `4:success`). |
| [`chaos/bank-fault-only-seed-2130356189-after-d57/`](chaos/bank-fault-only-seed-2130356189-after-d57/) | The same `bank-fault-only` seed on `90009c0`. | `check.txt`: **RESULT: PASS**, 100/100, 0 crashes (no kills: D57 changes nothing here). |
| [`chaos/day2-exit/`](chaos/day2-exit/) | **Expected to fail, kept as it finished.** Step 10b (reviewer decision 1): `npm run chaos-seeds -- --seeds 2 --jobs 500` on `0a30ac0`: the standard family (kills every 5–15 s, a 45 s pause), 4 workers, drained until settled. | `tally.md`: **RESULT: FAIL (1 of 2)**. Seed 2 PASS; seed 1 ok=500, 0 duplicates, 0 lost, but 1 job `needs_human` / `verify_exhausted`: its worker and all 3 of its verifiers were killed (D45's cap of 3). `README.md`: the trace and the exposure (~1% of verify cycles). |
| [`chaos/day2-exit-after-d58/`](chaos/day2-exit-after-d58/) | The same 2 seeds on `d84b556`: D58, one crash budget per job (every worker death counts; no separate verify cap). | `tally.md`: **RESULT: PASS (2/2)**, 1000/1000 ok, 0 duplicates, 0 lost, 0 `needs_human`; 3 dead verifiers re-claimed and decided `already_done`; 2 jobs leased past `max_attempts` (D57). `README.md`: same schedule, not the same interleaving; the escalated job's own history is replayed in the property tests. |
| [`chaos/day2-exit-final/`](../proof/chaos-20-seeds/) | **The Day-2 exit.** The builder's overnight batch, `npm run chaos-seeds -- --seeds 20 --jobs 500 --out evidence/chaos/day2-exit-final`: 20 seeds of the standard family, all on `9d38bb2` (D60); seeds 1–2 are those of `day2-exit/` and `day2-exit-after-d58/`. Committed exactly as the runner wrote it, plus a README. | `tally.md`: **RESULT: PASS WITH 1 ESCALATION BY CRASH CAP (ATTRIBUTED)**, 20/20 seeds passed their judge: 10,000 jobs, 1,582 kills, **0 DUPLICATE, 0 LOST**, 9,999 succeeded, 1 `needs_human` / `crash_limit` with 0 ledger rows (seed 20: its worker and 4 verifiers in a row killed by the schedule). The resubmit path ran 9 times, each reconciled `[1]`. `README.md`: the totals, every recovery kind, the escalation traced and what an operator does with it. |
| [`clean-clone-check/`](clean-clone-check/) | Step 11 (plan section 10, item 4): a fresh clone of `fleet/day-1` (`9d38bb2`) in a new directory, set up by following the README exactly, then the one-command chaos run on a freshly drawn seed. | `README.md`: **RESULT: PASS**, every command with its log, exit code and wall time, and the versions; no README step wrong or missing. `chaos-run/check.txt`: seed 757102590, 100/100 succeeded, 16 kills and the pause, 0 DUPLICATE, 0 LOST, stamped `9d38bb2` with no `+dirty`. |
| [`clean-clone-check/2026-12-10-quickstart/`](clean-clone-check/2026-12-10-quickstart/README.md) | The rewritten README's Quickstart, run verbatim from a fresh clone of `docs/readme` at `d6c3cc8` in a new folder outside the repo, then Grafana and Jaeger opened. | `README.md`: **RESULT: PASS**, every command exit 0. `chaos-run/check.txt`: seed 1579113541, 13 kills and the freeze, ok=100, 0 DUPLICATE, 0 LOST; the frozen worker's `committing` job verified `[0, 0]`, resubmitted, reconciled `[1]`. `07-ui-check.txt`: both UIs HTTP 200; `grafana-home.png`, `jaeger-search.png`. |
| [`step-11/`](step-11/) | Step 11: the independent check of `chaos/day2-exit-final/` run before it was committed (`check-day2-exit-final.mjs`, read-only). | `day2-exit-final-check.txt`: **RESULT: PASS**. One commit, no stray or interrupted folder; every `tally.md` cell equals its `summary.json`; a recount from the raw `jobs.json` + `ledger.json` gives the same verdicts; the escalation's 5 deaths found in `events.jsonl`. |
| [`crash-matrix/step-10b-final-5-2/`](crash-matrix/step-10b-final-5-2/) | Step 10b: the 5 s / 2 s matrix re-run on the Step 10b code (clean `b3892d4`: D55, D57, D58, D59), `--expect step-10`. | `matrix.md`: **23/23**, `RESULT: PASS`, 1 row everywhere; the pre-intent points requeued without using an attempt; `before-submit` and its 3 variants resubmitted `[0, 0]` and reconciled `[1]`. |
| [`crash-matrix/step-10-production-30-10/`](../proof/crash-matrix-30s-10s/) | Step 10b: the crash-point matrix at the production lease 30 s / heartbeat 10 s, `--expect step-10`, on `255f92f`. | `matrix.md`: **23/23**, `RESULT: PASS`, 1 row everywhere, the same outcomes as at 5 s / 2 s; every killed verifier re-claimed (T6.5) and decided. `README.md`: the earlier attempt before D58, stopped and not kept. |
| [`step-13a/`](step-13a/README.md) | Day 3, Step 13a: the telemetry core. Every `npm test` log (two failed runs kept, `flakes.md`), the dependency lockdiff, the crash matrix with `--telemetry dead`, the mutation check, a standard chaos seed with Compose's telemetry on, a `/metrics` scrape of the composed fleet, and the image size before and after. | `README.md`: `npm test` ×3 **72 files, 780 passed** each; matrix **23/23** with telemetry pointed at a dead collector; mutation check **15/15**; chaos seed 412432443 **PASS** (100/100, 0 DUPLICATE, 0 LOST, stamped `7444087`); image +22.4 MB. |
| [`step-10b/`](step-10b/) | Fleet Step 10b: every full `npm test` log (raw, exit code and wall time; one per code commit, then the final ×3) and the mutation check's stdout per change. | `npm-test-final-x3-run{1,2,3}.txt`: 3 back-to-back runs on the final code, each **66 files, 723 tests passed**, 0 failed, 0 skipped, no flake (223 s, 197.5 s, 204.8 s). `mutation-check-final-stdout.txt`: 12/12. |
| [`load-test/`](../proof/load-test/summary.md) | Step 15: the load test (D79, D80). `npm run load-test -- --out evidence/load-test` on clean `991981f`: a warm-up, then 3 interleaved passes over 1, 2, 4, 6 and 8 workers, 200 transfers each, no faults, the cap at 8. | `summary.md`: **RESULT: PASS**, 16/16 runs, every oracle 0 duplicates and 0 lost; medians 33.4 / 56.3 / 74.7 / 77.4 / 79.2 jobs/min; the CPU tables and the run-by-run drift; `throughput.svg`; each run's `check.txt`, `run.json`, raw rows and samples; `cpu-topology.txt`. |
| [`load-test/discarded-first-matrix/`](../proof/load-test/discarded-first-matrix/README.md) | Step 15: the first full matrix, **discarded**: two tracked docs were edited while it ran, so its 15 measured runs are stamped `+dirty`. | `README.md` says why; the summary, the chart and each run's `run.json` and `check.txt` are kept. The runner now refuses a dirty tree. |
| [`step-16/`](step-16/README.md) | Step 16: hardening (D81–D86). Every test run's full log, the crash matrix at 5 s / 2 s, the mutation check, a standard chaos seed, the image-pin checks, the knip reports, the clone size, and the one flake. | `README.md`: `npm test` ×3 **93 files, 1026 passed** each; matrix **23/23**; mutation check **18/18** (mutant 18: the screenshot mask dropped); chaos seed 16 **PASS** (100/100, 0 DUPLICATE, 0 LOST, stamped `57c72d7`); `flakes.md`: the breaker status test's wall-clock pin, fixed. |

## Day 2, Step 8: before / after

The same judges, before Day 2 (Step 7) and after Step 8 (leases, heartbeat, fenced commit intent,
recovery). Nothing was retuned: the matrix only gained its Expected column, chaos only gained report
lines.

| Judge | Before (Step 7) | After (Step 8) |
| --- | --- | --- |
| Crash-point matrix | `crash-matrix/before-day2/`: **1/16**, LOST at 15 points (1 row from `after-submit` on) | `crash-matrix/step-08/`: **16/16** against the Step 8 expectations: 11 pre-intent points requeued and finished (attempt 2, 1 row); `before-submit` `needs_human` 0 rows; 3 post-click points `needs_human` 1 row; `after-complete` done |
| Chaos | `chaos/before-day2/` (seed 2024306878): **FAIL**, 61 ok, 39 LOST, 0 duplicates (meaningless: no second runner existed) | `chaos/step-08-seed-848183018/`: **PASS**, 100 ok, 0 LOST, 0 duplicates, with second runners: 10 jobs recovered and re-run, a frozen worker woke into a lost lease and stopped |

**Still red (or not yet the final answer) until Step 9:** an expired `committing` job ends
`needs_human` / `commit_uncertain` (matrix: `before-submit`, `after-submit`, `after-step-12`,
`before-complete`; chaos: 1 of 100) instead of being verified against the bank's history; the
recovery-internal crash points do not exist yet. Step 10: 20+ chaos seeds, the 30/10 matrix run, and the
zombie-window measurement with the reconcile pass.

## Day 2, Step 9: before / after

The same judges, after Step 9 (verify: T5, the history lookup with settle-and-recheck, T7, deferral,
recovery T6.4–T6.7). The matrix gained its `step-09` expectations and two-fault scenarios. Chaos gained
its verify report lines and the "no `needs_human`" condition. Nothing else was retuned.

| Judge | Before (Step 7) | Step 8 | After (Step 9) |
| --- | --- | --- | --- |
| Crash-point matrix | **1/16** (LOST at 15 points) | **16/16** against the interim: after-intent points `needs_human` | `crash-matrix/step-09/`: **23/23**: `before-submit` → verify `[0, 0]` → resubmitted, attempt 2; `after-submit` / `after-step-12` / `before-complete` → verify `[1]` → `already_done`, attempt 1; the 7 recovery-internal scenarios re-verified or requeued; 1 row in every scenario, none `needs_human` |
| Chaos | **FAIL**: 39 LOST | **PASS**, 1 job parked `needs_human` | `chaos/step-09-seed-14449393/`: **PASS**, 100 ok, 0 LOST, 0 duplicates, **0 `needs_human`**: the 3 jobs killed after their intent were verified `[1]` → `already_done` |

Step 9 adds two judges with no "before":
- `settle-vs-history-lag/` (PASS). Its DUPLICATE runs are expected: they show what happens when the
  settle period is shorter than the history lag (D47).
- `verify-bank-outage-30s/` (PASS).

**Still open after Step 9 (Step 10):** chaos at 20+ seeds; the matrix at the production 30/10; the
zombie stall-after-intent duplicate, made loud by the reconcile pass (the only window verify cannot
close); the crash tests required in CI.

## Day 2, Step 10a: before / after

Step 10a adds the requeue backoff (D49), the reconcile pass (D50, D51), the zombie stall (D52), the crash tests
in `npm test` (D53) and the mutation check (D54). The matrix gained `--expect step-10` (drained until settled,
the resubmit paths reconciled); the verify scenarios drain until settled.

| Judge | After Step 9 | After Step 10a |
| --- | --- | --- |
| Crash-point matrix (5 s / 2 s) | 23/23 (`step-09`) | **23/23** against `step-10` (`crash-matrix/step-10a/`; CI Linux `crash-matrix/ci-linux-step-10a/`, now a failing job when red) |
| History lag vs settle | PASS; the `[0, 0]` runs were silent DUPLICATEs | **PASS** (`step-10/verify-scenarios/lag/`): the same DUPLICATEs, now **flagged** `needs_human` / `duplicate_suspected` |
| A 30 s outage during verifies | PASS | **PASS** (`step-10/verify-scenarios/outage/`); the resubmitted jobs reconciled `[1]` |
| The zombie window | the honest limit, a silent DUPLICATE (the property tests' deterministic scenario) | **PASS** (`zombie-window-limit/`): the duplicate happens and is detected |
| Planted bugs | 4, checked once by hand (`step-09/mutation-check-property-tests.txt`) | **8/8** caught by `npm run mutation-check` (`mutation-check/`), in CI on every push |
| A 30 s bank outage before Submit | a job burned its 3 attempts and failed | the attempts back off; the attempt after the outage succeeds (`faults.db.test.ts`, in `npm test`) |

**Still open after 10a (Step 10b):** chaos at 500 jobs × 20 seeds (the builder runs the batch), the bank-fault
chaos runs, the matrix at the production 30 / 10, the README case study.

## Day 2, Step 10b: before / after

Step 10b adds chaos at scale and the bank-fault families (D56), and changes how a worker's death is charged:
- D57: deaths before the intent use no attempt;
- D58: every death counts against ONE crash budget per job, and no separate verify cap;
- D59: a reconciler's deaths are counted apart;
- D60: one batch, one commit.

Each "before" is a real run, kept as it finished, and each "after" is the same seed on the new code.

| Judge | Before | After |
| --- | --- | --- |
| The bank down 30 s and slow 60 s, plus 16 kills and the pause (seed 41379566) | `chaos/bank-fault-kills-seed-41379566/`: **FAIL**, 2 jobs failed with 0 rows: their kills used up the attempts meant for the outage | `…-after-d57/`: **PASS**, 100/100, 0 failed, 0 duplicates; 3 jobs ran a 4th lease because their crashes used no attempt |
| The bank down and slow, no kills (seed 2130356189) | `chaos/bank-fault-only-seed-2130356189/`: PASS (before D57) | `…-after-d57/`: **PASS**, unchanged (no kills, no crashes) |
| Chaos at scale, 500 jobs, 4 workers, the standard family (seeds 2080386450, 1980443797) | `chaos/day2-exit/`: **FAIL (1 of 2)**, 1 job `needs_human` after its worker and its 3 verifiers were killed | `chaos/day2-exit-after-d58/`: **PASS (2/2)**, 1000/1000 ok, 0 duplicates, 0 lost, 0 `needs_human` |
| Crash-point matrix, 5 s / 2 s | 23/23 at 10a (`crash-matrix/step-10a/`) | **23/23** on the 10b code (`crash-matrix/step-10b-final-5-2/`) |
| Crash-point matrix, production 30 s / 10 s | not run before | **23/23** (`crash-matrix/step-10-production-30-10/`) |
| Planted bugs | 8/8 at 10a | **12/12** on the final code (`mutation-check/`): 09–10 (D55), 11 (D57), 12 (D58) |

**Still open after 10b:** the 20-seed batch (`chaos/day2-exit-final/`, the builder's overnight run), and the
clean-clone check (plan section 10, item 4). **Both closed in Step 11:**

| Judge | Before | After (Step 11) |
| --- | --- | --- |
| Chaos at scale, 20 seeds × 500 jobs, 4 workers, the standard family, one commit | 2 seeds: `chaos/day2-exit/` FAIL (1 of 2) before D58, `chaos/day2-exit-after-d58/` PASS (2/2) | `chaos/day2-exit-final/`: **20/20 seeds passed**, 10,000 jobs, 1,582 kills, 0 DUPLICATE, 0 LOST, 9,999 succeeded; 1 `needs_human` / `crash_limit`, attributed, 0 ledger rows (not a plain pass) |
| The README from a fresh clone | not checked (every 10b run used this working tree) | `clean-clone-check/`: **PASS**, `npm ci` → `docker compose up -d --build` → `npm run chaos -- --seed 757102590`: 100/100, 0 DUPLICATE, 0 LOST; no README step wrong or missing |
| Mutation check in CI, kept in the repo | `mutation-check/ci-linux/`: the 10a run, 8/8 | the same folder: CI run 44425004620 on `9d38bb2`, **12/12**, the whole artifact |

## Provenance

- `discovery-member-lookup/` is one of the exact 3 folders in the project's history that contain a
  `model_call` log entry — the only artifact only a genuine LLM-driven discovery run produces —
  confirming it was never generated by an automated test.
- `escalation-handoff/` is a genuine manual `operator` run: `escalation_raised` and
  `escalation_resumed` are ~4 minutes apart, consistent with a person actually operating the
  browser, not the millisecond-scale automated escalation tests.
- `replay-success/`, `replay-business-outcome/`, and `replay-hostile-tenant/` were each generated
  fresh via direct CLI invocation (`npx tsx src/cli/index.ts replay ...`) specifically for their
  curation pass, so their provenance is unambiguous.
- `replay-tenant-b/` is a real `--tenant tenant-b` CLI run (found already sitting in the working
  tree, not freshly generated for this pass) — confirmed genuine by its `drift` entries matching
  tenant-b's own fingerprint exactly (`step-05 roleName→css`, `step-06 labelText→tableCell`; no
  other tenant produces that pair — tenant-c's hostile run produces six drift entries with
  different strategy pairs, not two), rather than fabricated to fill the gap.
- Every other historical `replay` evidence folder was indistinguishable from a `vitest` test run
  (both write through the same code path) or a redundant duplicate of an already-curated
  scenario, and was deleted rather than risk mislabeling test/duplicate output as a demo
  artifact. This includes a second pass: 5 more raw `member-lookup-<timestamp>-<hash>/` folders
  (one entirely empty, from a crashed run) accumulated as manual-verification byproducts while
  building the catalog and confidence-gate features and were removed the same way, for the same
  reason.
- As of this curation, `vitest` runs can no longer write into this directory at all —
  `defaultEvidenceBaseDir()` (`src/evidence/recorder.ts`) routes test runs to the OS temp
  directory instead, detected via Vitest's own `process.env.VITEST` flag. Only real
  `discover`/`replay`/`operator` CLI invocations write here going forward.
- `catalog-agent-invoke/` was generated by running the exact command in its own Scenario cell
  (`npx tsx examples/agent-demo.ts`) and capturing its real stdout verbatim as `demo-output.txt` —
  the transcript is what proves the run came from the HTTP catalog surface rather than a plain
  CLI replay, since `run.jsonl`'s content alone can't tell the two apart.
- `confidence-approval-gate/` was generated against a throwaway capability id (`confidence-demo`,
  a copy of `member-lookup.json` with the id changed) specifically so this curation pass would
  never touch the real, already-approved `status/member-lookup.json`. All 5 runs are real
  `npx tsx src/cli/index.ts replay ...` invocations, captured in invocation order into
  `sequence-output.txt`; `04-promotion-run-3/` is genuinely where auto-promotion fires (verified
  by reading `status/confidence-demo.json` back mid-sequence, also in the transcript). The
  throwaway artifact file and its `status/confidence-demo.json` were deleted after curation — the
  evidence folder is the permanent record, not a live capability in the catalog.
