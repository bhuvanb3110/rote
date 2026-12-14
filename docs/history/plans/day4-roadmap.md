# Day 4 roadmap: limits, numbers, story (plan only)

Written 2026-12-12 on `plan/day4`, from `main` at `862cb67`. Day 3 is complete (PRs #4–#8). Day 4 is four steps. Each
step has its own branch, plan file and PR, and ends with the usual handoff report. This file and `step-14.md` ride in
with Step 14's PR. The reviewer decisions on 13c are in `docs/plans/step-13.md`, and each one is placed below.

Rules for every step:
- **Proof by risk** (`CLAUDE.md`):
  - Steps 14 and 15 touch the fleet core, so they get the full proof.
  - Step 16 is mixed: each commit is proved at its own level.
  - Step 17 is docs and evidence: `check:links`, plus the runs it re-takes.
- **Public docs follow the README rules:** no Day, Step or D-numbers, and every number links to its evidence.

| Step | Contents | Proof level | Exit |
| --- | --- | --- | --- |
| **14: circuit breaker** | First commit: the two stale README pointers in code (the dashboard's description; the comment in `src/telemetry/names.ts`). Then the breaker, per (capability, tenant) since reviewer decision 2 (closed / open / half-open; K consecutive failures or rolling confidence below the threshold; a 60 s cooldown; exactly one probe; state in Postgres; while it is open, jobs wait instead of failing). Its metrics, the dashboard's breaker panels and span events. The demo: break a locator mid-run, and the breaker opens after a few jobs, not hundreds. A run with the breaker off gives the contrast. The per-bank cap: confirm and document it, with a measured number. 13c decision 5 documented. README: one line in Results; `docs/FLEET_DESIGN.md`: a paragraph. | Full: `npm test` before each fleet-core commit, ×3 at the end, the crash matrix, the mutation check (17/17), chaos | The demo's judge PASS with the breaker, and its counterfactual recorded. A standard chaos seed PASS with 0 breaker opens. A bank-fault seed PASS. Plan: `step-14.md` |
| **15: load test** | 1, 2, 4, 6 and 8 workers (reviewer decision 9: all five, with the observability stack off; what happens at 8 is reported, and an OOM there is a finding, not a failure; the actual per-worker memory is recorded), 200 jobs each, with the per-bank cap raised so it is not the limit. Jobs/min, p50 and p95, CPU and memory (`docker stats`, host and VM). Find where throughput stops growing, and why: CPU, browser memory, Postgres, the mock bank, or the dequeue (REPO_NOTES limitation 7, the hot tenant). A chart (script-made, committed). One README line replaces "Throughput so far"; the details go in the docs. The laptop is set to never sleep (logged in the evidence). | Full, because the run harness shares the fleet's code. Any code change in the fleet core gets the full proof | Every worker count has a committed, script-checked run, and the oracle PASSes on each. The bottleneck is named, with the measurement behind it |
| **16: hardening** (changed 2026-12-13: see "Scope changes" below; the plan is `step-16.md`) | 13c decisions 1, 2 and 7. Playwright screenshot `mask` for elements that show credentials (REPO_NOTES limitation 1). *Optional:* `transfer-history-lookup` 1.3.0 reading every match's reference; drop it if time drags. *Optional:* dead code removed with knip. **The evidence diet:** each run's verdict files stay in the repo. The raw logs and screenshots of passing runs move to GitHub Release zip assets, with a sha256 recorded next to each run. Nothing is deleted from history, and every README and doc link still resolves (`check:links`). | Per commit: masking and decision 7 touch replay and the worker (fleet core, full proof). Decisions 1 and 2, and the CI changes: `test:fast`, then `npm test` once before the push. The evidence diet: `check:links` and a script that checks every recorded sha256 | The four required CI checks are green. Every moved file can be fetched from its Release asset and matches its sha256 |
| **17: final polish** | 13c decisions 6 and 10: the trace picker redone, then the canonical proof re-run on a clean tree. A dashboard capture during a chaos run, with the breaker panel. The README's final numbers and the resume line, every figure linked. The numbers for the demo deck's new slide (reviewer decision 8: the reviewer makes the slide in chat; this step only supplies the numbers). A refreshed `REPORT.md`. Delete the `fleet/day-1` branch once nothing links to it (a script greps the repo and the docs for the branch URL first). The 2-minute video's shot list. Added 2026-12-13: the repo tidy, moves only (see "Scope changes"). | Docs and evidence: `check:links`; each re-taken run with its own judge | Every deliverable in `FLEET_BRIEF.md` exists, or is named as the reviewer's call (below) |

## Order and dependencies

- **14 comes before 15.** The breaker adds a predicate and a row lock to the dequeue and to T4, so the load test
  should measure the code that ships.
- ~~**16's evidence diet comes before 17.** The final README then links to the diet's layout, not to files about to
  move.~~ The diet is dropped. Step 17's tidy moves the files, so its README links the new layout.
- **17 runs last.** Its screenshots and numbers need a clean tree, and every earlier step merged.

## Risks

- **8 workers do not fit the brief's memory amendment.** It says 1, 2, 4 and 6 (8 GB laptop, Docker about 3.9 GiB).
  Workers have `mem_limit: 700m`, so 8 × 700m is 5.6 GiB, more than the whole VM. The plan for Step 15:
  - run 8 workers with the observability stack off and the per-worker limit unchanged;
  - record what happens, OOM included, as the finding;
  - never lower a limit just to make a number fit.
- ~~**Step 14's open question 1 is blocking:** the tenant-c confidence finding (`step-14.md` section 1). The breaker
  cannot ship with the brief's rule unchanged.~~ Answered: option A, a tenant-c override first (reviewer decision 1).
- ~~**The Release-asset move (16)** must keep evidence verifiable offline. The sha256 next to each run, and a fetch
  script, make that possible. The assets belong to the GitHub repo, so their URLs must stay stable.~~ Dropped with the
  evidence diet (see "Scope changes").

## Scope changes (2026-12-13, with the Step 16 instruction)

Given after PR #10 (Step 15) merged into `main` (`dea79b0`).
- **Dropped: the evidence diet** (Step 16). Git stores identical files once, compressed, so the repo's size on disk
  overstates what a clone costs. Measured by `scripts/clone-size.ts` on a full clone of `main` at `dea79b0`
  ([summary](../../../evidence/history/step-16/clone-size/summary.md)):
  - **a clone's `.git` folder is 23.2 MiB;**
  - **the checked-out files are 153.6 MiB** (11,192 files), 150.3 MiB of it `evidence/`.
  
  The instruction's figures were ~24 MB and ~185 MB. The clone matches. The checkout measured smaller: the script
  counts tracked files only, so a working copy's untracked and ignored files are not in it. The 10,855 evidence files
  hold 5,419 distinct contents, so moving files to Release assets would save a reader little download and cost every
  link.
- **Deferred: `transfer-history-lookup` 1.3.0** (reading every duplicate's reference, not only the first). Documented
  as a follow-up in `docs/FLEET_DESIGN.md`, "What is guaranteed, and what is not".
- **Added to Step 17, a repo tidy: moves only, no code.** Planned here, built in Step 17:
  - `evidence/proof/`: only the folders the README and FLEET_DESIGN cite, renamed without "step" or "day":
    - the 20-seed chaos batch;
    - the crash matrix;
    - the mutation check;
    - the clean-clone check;
    - the load test;
    - the breaker demo;
    - the zombie window;
    - settle vs history lag;
    - the observability proof.
  - `evidence/history/`: everything else.
  - `docs/history/`: the plans and REPO_NOTES. `DECISIONS.md` stays where it is.
  - Every link is rewritten by a script and verified by `check:links`, extended to `docs/history/` if that is cheap.
    The README and docs show no step or day name in any path they link.

## Reviewer decisions (2026-12-12)

The full list is in `step-14.md`, "Reviewer decisions". The two on this roadmap:
- **Decision 8 (open question 1):** the demo deck's slide is done by the reviewer in chat in the final step. Step 17
  only supplies the numbers.
- **Decision 9 (open question 2):** Step 15 runs 1, 2, 4, 6 AND 8 workers with the observability stack off, reports
  what happens at 8 (an OOM is a finding, not a failure), and records the actual per-worker memory.
- Step 14's blocking question is answered (option A), and its breaker is per (capability, tenant) (decision 2).

## Open questions on the roadmap

*Both answered: see above.*

1. **The demo deck's new slide** (a deliverable in `FLEET_BRIEF.md`) is in no step above. Should it go in Step 17,
   or is it the builder's own task, like recording the video?
2. **Step 15's 8-worker point**, as described in Risks: run it with the stack off and report what happens, or drop it
   in favour of the brief's 1, 2, 4 and 6?
