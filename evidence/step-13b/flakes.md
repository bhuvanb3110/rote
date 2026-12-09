# Step 13b: flakes seen while building

## 1. `src/replay/fleet.test.ts`, the two `onStep` tests: "Test timed out in 5000ms" (commit 4's first run)

**Seen:** `npm-test-worker-spans-run1-RED-flake.txt` (kept as recorded): 75 files, **2 failed**, 807 passed, 487.1 s.

The run was commit 4's suite (worker and API spans) in a separate worktree, while the builder ran `npm run typecheck`
(tsc, CPU-heavy) in the main checkout at the same time. Neither failing test is touched by 13b:
- `onStep hook (D34) > absent: nothing changes`: 5178 ms, timed out at vitest's default 5000 ms.
- `onStep hook (D34) > called once per step that completed…`: 5335 ms, timed out too, after first failing
  "expected [BrowserContext] to have a length of +0 but got 1" (a context the timed-out test above left open).

**Why it is load, not 13b:**
- Each of the two tests runs one full browser transfer with no `observe` (the path 13b's replay change does not
  reach: `observeRunEnd` returns at once without `observe`), under vitest's **default 5 s timeout**.
- Every other full transfer in the same file sets 30 s.
- `fleet.test.ts` took 150 s for its 33 tests in that run, and the whole suite took 487 s against 403 s for the commit
  before it.

**Rerun:** commit 4's suite again in the worktree, the same 13 files on the same commit, with the machine otherwise
idle: **75 files, 809/809 passed, 445.0 s** (`npm-test-worker-spans.txt`). Both `onStep` tests passed.

**Not fixed here.** Giving the two tests the file's 30 s would be a one-line change, but it is a test-timeout change
outside 13b's scope. It goes to the reviewer as an open question rather than into a 13b commit.
