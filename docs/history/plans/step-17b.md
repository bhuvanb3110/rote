# Step 17b: four follow-ups (plan, written first)

Reads `CLAUDE.md`, `docs/history/plans/step-17.md` ("Built" and its four open questions), D71 (and its amendment),
D83, D88, D90. Branch `chore/followups`, from `main` at `59d6dd7` (PR #12 merged; `fleet/day-1` and `plan/day4` are
gone from the remote). Per the step's request, this plan is written first and the build follows it directly. Next free:
D92, mutant 20.

Proof level (the step's instruction): items 1 and 2 touch the chaos judge and telemetry, outside the money path; item 4
changes comments only. So `npm run test:fast` before each code commit, the full `npm test` once before pushing,
`typecheck`, `check:links`, `npm audit` (reported, never `audit fix`); the mutation check runs in CI. Then one standard
chaos run with `--observability`. Evidence in `evidence/history/step-17b/`.

## 1. The orphan rule, generalized (open question 1; D92)

An orphan is excused only when **the worker responsible for emitting its missing parent** was killed by the chaos
schedule within the export window after **the write that should have produced it**. Every other orphan fails the run.

- `src/telemetry/orphans.ts`: the rule names that worker and write, per row (`emitterOf`):
  - a row its holder closed itself (`success`, `already_done`...): the holder, at its closing write (D71, unchanged);
  - a row recovery closed `crashed`: the worker that recovered it, at the recovery write (`ended_at` is set in the
    recovery's own transaction). The recoverer is read from the row's `error`, which the recovery writes
    (`recovered by <id>` in `recover.ts`, `re-claimed by <id>` / `(R3, <id>)` in `reconcile.ts`); a `crashed` row
    whose text names no one is unexplained;
  - `lease_lost`, `illegal_transition`, `handed_off`: nobody emits the holder, so no one can excuse it (the D71
    amendment stands).
  The orphan must still come from the row's holder (its own children), and the row must be the only one with that id.
- `scripts/lib/jaeger.ts`: the kill is looked for on **that** worker's replica, in `[write, write + 3 s]`. The
  explanation names which case it was.
- **Tests.** Unit: a `crashed` row explained by a kill of its recoverer; not by a kill of the dead holder; not without
  a kill; not when the recoverer is unnamed. On the real data: attempt 10's saved rows, events and traces
  (`evidence/history/step-17/observability-attempt-10-…/chaos/`) give 0 unexplained under the new rule, and the same
  files with the recovering worker's kill removed give the 13 unexplained orphans the run failed on.
- A test that the recoverer's name really is in the row recovery writes (`recover.db.test.ts`), so the rule cannot
  drift from the text it reads.
- `docs/FLEET_DESIGN.md`: the two "Limits" bullets become one. REPO_NOTES.

## 2. A synthesized span's replica (D83 amendment)

- `StartSpanOptions.synthesizedFor: { replica }`: on a synthesized holder span (`job.attempt.recovered`, a
  synthesized `commit.verify`, a synthesized `job.reconcile`), `replica` is the **dead** worker's replica, parsed
  from its worker id (`<hostname>-<pid>-<4 hex>`, `src/worker/main.ts`), and the recovering process's own replica goes
  to `emitted_by_replica`. An id that does not parse (a `ROTE_WORKER_ID` override) gives no `replica`, never the
  wrong one. Both stay process attributes: no caller can set them through `attributes`.
- Tests: `telemetry.test.ts` (the option), `telemetryEvents.test.ts` (each of the three synthesized spans, the
  parser, and `job.recover` keeping the recoverer's replica), `redaction.test.ts` (the allowlist).
- FLEET_DESIGN's `replica` paragraph.

## 3. Pruning the two old crash matrices (open question 2)

`npm run crash-matrix:prune` (D88: every failing scenario's PNGs, plus one canonical passing scenario's) on
`evidence/history/step-14/crash-matrix/` and `evidence/proof/telemetry-failure/crash-matrix-telemetry-dead/`. The
counts (before, deleted, kept) go in each folder's `screenshots-pruned.txt` and the step's evidence README.

## 4. Pre-tidy paths in code comments (open question 3)

`scripts/comment-paths.ts` (pure parts in `scripts/lib/commentPaths.ts`, tested) rewrites each path in a comment
through `docs/history/MOVES.md` (the most specific row wins, `scripts/lib/tidy.ts`'s `mapPath`).
- TypeScript/JavaScript: comments are found with the TypeScript parser (every token's leading trivia), so a string,
  a template or a regex is never touched. **Proof, per file, or the script writes nothing:** the token stream
  (kind and text of every token) is identical before and after, and `transpileModule` with `removeComments` emits
  identical output.
- YAML, the Dockerfile and the PowerShell scripts: only full-line `#` comments are rewritten; the proof is that every
  changed line is such a comment before and after, and each YAML file parses to the same value.
- **Not rewritten:** `db/migrations/*.sql` (forward-only, never edited once applied), `scripts/tidy.ts` and its test
  (their old paths are the move table itself), string literals anywhere (test data, examples).
- The counts (comments, paths, files; the ones left and why) go in the evidence. A D90 amendment.

## Commits (planned order)

1. This plan (`check:links`).
2. The orphan rule and its tests (`test:fast`).
3. The synthesized replica and its tests (`test:fast`).
4. Evidence: the two crash matrices pruned.
5. The comment-path script and its test (`test:fast`).
6. The comment rewrite itself, with the script's proof output (`test:fast`, `typecheck`).
7. Docs: DECISIONS (D92, the D83 and D90 amendments), FLEET_DESIGN, REPO_NOTES, the evidence README
   (`check:links`).
8. The full `npm test` once, `typecheck`, `npm audit`, `check:links`; the chaos run with `--observability`; push.

Then the PR into `main` ("chore: follow-ups: orphan rule, synthesized replica, pruning, comment paths"), its four
required checks reported. Not merged.

## Built (2026-12-14)

All four items, in the planned order. Where the build left the plan:

- **Item 1, the real data.** Without the recovering worker's kill, attempt 10 fails on 28 orphans, not 13. That one
  kill also explained 15 orphans of that worker's own job under D71: its `success` write was 15 ms before the recovery
  write. The test states both. Step 17's "killed 751 ms after" was when chaos logged the kill; it was issued 155 ms
  after the write (D91 amendment).
- **Item 4, the parser.** `typescript` 7.0.2 has no JS API. The proof became the compiler's own emit
  (`tsc --removeComments`, whole tree, before and after), and a small lexer finds the comments. `oxc-parser` and
  `esbuild` are only transitive dependencies here, and adding one is a dependency step.
- **Item 4, live lines.** The first dry run would have rewritten 12 paths in comments that state what the code does
  today (an `--out` default the code still builds, a usage line, `collect()`'s behaviour). Rewritten, each would
  contradict the code beside it. A reviewed `LIVE` list keeps them (commit `a95c996`).
- **Item 3, a claim corrected before commit.** Seven crash matrices from before the screenshot rule still hold 3,284
  PNGs. They were not in the request, so they are left and raised as a question.
- **D92 plus amendments**, rather than new numbers, for items 2–4: each changes an existing decision (D83, D88,
  D90). Next free: D93, mutant 20 (no mutant was added).

**Proof.**
- `test:fast` before every code commit (logs 01–05, all green).
- The full `npm test` once before pushing: 97 files, 1081 passed (log 06).
- `typecheck` clean, `npm audit` 0 vulnerabilities, `check:links` OK, `deadcode` unchanged.
- The chaos run with `--observability`: PASS, 100/100 ok, 15 orphans all explained.
- Evidence: `evidence/history/step-17b/README.md`.

**Open questions for the reviewer.**
1. Prune the seven pre-rule crash matrices too (3,284 PNGs, `evidence/proof/crash-matrix-30s-10s/` among them)?
2. `verify-scenarios`, `mutation-check` and `evidence-day1-exit` still default `--out` to pre-tidy top-level folders
   (e.g. `evidence/settle-vs-history-lag`), so a rerun recreates them beside `proof/` and `history/`. Move those
   defaults (code outside the fleet core)?

## Review round (2026-12-14): both questions answered yes, in this PR

The reviewer approved PR #13 and answered both questions yes, in this PR. The reviewer specified the build; this
section records it.

**5. The seven pre-rule crash matrices pruned (D88 amendment).** `npm run crash-matrix:prune` on each:
`evidence/history/crash-matrix/{before-day2,step-08,step-09,step-10a,step-10b-final-5-2}/`,
`evidence/history/step-12/crash-matrix/` and `evidence/proof/crash-matrix-30s-10s/` (which keeps its canonical
`after-submit` run's screenshots). No doc links a PNG in any of them (searched first). Counts in each
`screenshots-pruned.txt`, the D88 amendment and the step's evidence README.

**6. Every default output under a git-ignored `evidence/runs/` (D93).**
- `src/evidence/runs.ts`: `defaultRunDir(script, ...parts)` = `evidence/runs/<script>/...`, the one place a default
  is built. `.gitignore` gains `evidence/runs/`.
- The defaults that move, each to `evidence/runs/<the script's file name>/`, keeping its old leaf name:
  - `--out` defaults: `chaos`, `crash-matrix`, `breaker-demo`, `evidence-day1-exit`, `mutation-check`,
    `observability-proof` and `verify-scenarios`;
  - fixed outputs, which have no `--out`: `evidence-queue`, `evidence-tenant-confidence` and
    `evidence-transfer-replay`;
  - the CLI's evidence recorder (`discover`, `replay`, `catalog invoke`, `operator`): `evidence/<runId>/` becomes
    `evidence/runs/cli/<runId>/`. It is the most routine run of all, and it wrote straight into the top of
    `evidence/`.
- The examples in the "`--out` is required" messages (`chaos-seeds`, `load-test`) and in the usage lines point
  into `evidence/runs/` too, so following one never recreates an old folder.
- `comment-paths`' `LIVE` list shrinks with it: the lines it kept now state the new defaults.
- **Tests:** `defaultRunDir`; `git check-ignore` agrees that `evidence/runs/` is ignored; and a guard that no
  non-test file under `scripts/` or `src/` builds a path under `evidence/` with `path.join` / `path.resolve`
  except through `defaultRunDir`.
- **Docs:** the README Quickstart's report path, `docs/OPERATING.md` (the chaos default, plus one paragraph on
  `evidence/runs/`), `docs/CAPABILITIES.md` (where discovery's evidence goes), `evidence/README.md`, D93,
  REPO_NOTES. Then `check:links`.

**Proof:** `test:fast` before each code commit, the full `npm test` once, `check:links`; push, then the four
required checks.

### Built (2026-12-14)

As planned. Where the build left it:
- **More than the three scripts named in the question.** Ten scripts plus the CLI recorder had a default or fixed
  output under the top of `evidence/`.
- **The `.ps1` usage examples moved too** (`-Log evidence/step-07/...`): following one would recreate an old folder.
  `comment-paths`' `LIVE` list is now empty.
- **One stale record path in a message** (`evidence-day1-exit`: Step 6's digest record) now names its post-tidy place.
- **A flake, reported:** `apiMetrics.db.test.ts`'s blocked-scrape timing failed once under `test:fast` (1,028 ms
  against 288 ms), then passed 3 of 3 alone and on every later run. That run, and the next, had the whole Compose
  stack up beside them (started at 19:19, not checked first). So the proof was rerun from scratch with only Postgres
  up: `test:fast` 1046/1046, the full `npm test` 1086/1086 (logs 09 and 10).
- **Not done:** `evidence/README.md` (the evidence index) is unchanged. The edit adding a line about `runs/` was
  declined during the build; `docs/OPERATING.md`'s "Where runs write" carries it.
- Counts and logs: `evidence/history/step-17b/README.md`, sections 5 and 6. Next free: D94, mutant 20.
