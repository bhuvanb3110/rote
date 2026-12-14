# Flakes seen in Step 16

Every `npm test` and `test:fast` run in this step keeps its full log in `test-logs/`. One test failed once.

## `src/cli/breaker.db.test.ts` > "status: exit 0 with no breakers; exit 1 and a row per breaker when one is not closed; --json"

- **Seen:** once, in `test-logs/08-test-fast-knip-types.txt` (line 187), `test:fast`, 985 passed, 1 failed. The test
  took 14 s; the other 7 full-suite runs of this step before it passed this test.
- **What failed:** the assertion `4\d s` on the table's "cooldown left" column. The output was
  `transfer tenant-b open 5 0.50 39 s 0 1 consecutive_failures` (line 195): every other column was right.
- **Cause:** the test inserts an open breaker with `open_until = now() + 45 s`, then starts `rote breaker status` as a
  new process (`node --import tsx`). The column is the cooldown left at the moment the CLI reads it, so it counts down in
  wall time while that process starts. Under the full suite's load (85 files in parallel on the 8 GB laptop) the start
  took over 5 s, and 45 s became 39 s. The CLI was right; the test pinned a wall-clock value.
- **Fix:** the test measures the time from just before the insert to the CLI's exit and requires
  `floor(45 − elapsed) − 1 ≤ cooldown left ≤ 45` (the 1 s is for Postgres's clock, in Docker's VM, against the host's).
  The rest of the row is still matched exactly. A CLI that printed no cooldown, a wrong one, or one above the inserted
  45 s still fails.
- **After:** the file alone passes (2/2); `test:fast` passes, `test-logs/09-test-fast-flake-fix.txt`, 85 files,
  986/986. The later full runs of this step are in `test-logs/`.
- No other test pins a wall-clock countdown (searched: `\d s` patterns and `cooldownLeftSeconds` equalities in
  `src/**/*.test.ts`).
