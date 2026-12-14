# The first load-test matrix: discarded (mixed commit stamps)

This matrix ran on code commit `3d3230f`, from 01:23 to 02:24 UTC on 2026-12-14. Every run finished and every ledger
oracle passed ([summary](summary.md)).

It is **not** the result. Only the warm-up is stamped `3d3230f`. All 15 measured runs are stamped `3d3230f+dirty`,
because two tracked docs (`docs/DECISIONS.md` and `docs/OPERATING.md`) were edited while it ran.

The image under test was the same, because the Dockerfile copies no `docs/`. But a `+dirty` stamp cannot show what
differed, and the rule is one matrix, one clean commit. So:
- `scripts/load-test.ts` now refuses a dirty tree, and stops after any run whose stamp differs from the one it
  started with;
- the matrix was rerun on a clean commit, with no tracked file touched while it ran. The result is the
  [load test summary](../summary.md).

Kept here: each run's `run.json` (its numbers and oracle verdict) and `check.txt` (its log), plus the summary, the plan
and the runner's log. The raw rows (jobs, attempts, ledger, samples, container logs) are not committed.

It is kept for one reason: it shows how much the runs drift. Its first pass was faster at 2 and 4 workers than its
second and third (67.0 and 90.7 jobs/min, against 48.9–53.8 and 68.9–71.9). This is why the runs are interleaved,
and why each worker count is reported as a median with its min–max.
