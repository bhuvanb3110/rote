# Quickstart from a fresh clone (2026-12-14)

**RESULT: PASS.** The README's Quickstart was run verbatim from a fresh clone of branch `feat/day4-17-polish` at
`b64d75c`, in a new folder outside the repo (`C:\Users\hp\rote-quickstart-final`). Every command exited 0. The chaos
run ended `RESULT: PASS`: 100/100 ok, 0 duplicates, 0 lost, 0 orphan spans. Grafana and Jaeger both showed the run.
No README step was wrong or missing.

Two things went wrong along the way, both in how the check was run rather than in the README:

- `cp` was first sent to `cmd.exe`, which has no `cp`.
- The first Jaeger probe opened a search URL the README never gives.

Both are kept, and described below.

Run on the builder's Windows laptop (PowerShell 5.1, Docker Desktop, 8 GB). Versions are in [`versions.txt`](versions.txt):
Node v25.9.0, npm 11.0.0, git 2.54.0, Docker 29.9.3, Compose v5.7.0.

## The commands

| # | Command | Log | Exit | Wall |
| --- | --- | --- | --- | --- |
| 1 | `git clone --branch feat/day4-17-polish https://github.com/bhuvanb3110/rote.git` | [`01-git-clone.txt`](01-git-clone.txt) | 0 | 20.9 s |
| 2 | `cd rote` | [`02-cd-rote.txt`](02-cd-rote.txt) (HEAD `b64d75c`) | 0 | — |
| 3 | `npm ci` | [`03-npm-ci.txt`](03-npm-ci.txt) (0 vulnerabilities) | 0 | 9.1 s |
| 4 | `cp .env.example .env` | [`04-cp-env.txt`](04-cp-env.txt) | 0 | 0 s |
| 5 | `docker compose up -d --build` | [`05-compose-up.txt`](05-compose-up.txt) | 0 | 19.2 s |
| 6 | `npm run chaos -- --observability --keep-up` | [`06-chaos.txt`](06-chaos.txt) | 0 | 216.9 s |
| 7 | Grafana and Jaeger, the README's two URLs | [`07-ui-check.txt`](07-ui-check.txt), [`grafana-home.png`](grafana-home.png), [`jaeger-search.png`](jaeger-search.png) | — | — |
| 8 | `docker compose down` | [`08-compose-down.txt`](08-compose-down.txt) | 0 | 7.4 s |

[`summary.tsv`](summary.tsv) holds the same rows as the script wrote them.

- **Command 1** is the README's command plus `--branch feat/day4-17-polish`, because the branch is not merged yet
  and a plain clone would have tested `main`. Every other command is exactly as the README prints it.
- **Before the run**, the repo's own containers were removed with `docker compose down`
  ([`00-repo-stack-down.txt`](00-repo-stack-down.txt)). The Compose project is named `rote` in both trees, so the
  clone got fresh containers and an empty Prometheus. The named `pgdata` volume was kept; chaos resets the queue
  tables and the bank's ledger before it starts.
- **How each command ran.** Through `cmd /c`, with its output in its log, plus its exit code and wall time. Commands
  1–5 ran one at a time; 6 ran in the background with its log polled; 7 ran with the stack still up.
- **Command 4, `cp`,** is not a `cmd.exe` command, so the first try failed with exit 1
  ([`04a-cp-env-under-cmd.txt`](04a-cp-env-under-cmd.txt)). It then ran in PowerShell, where `cp` is built in, as in
  the earlier clean-clone check. The Quickstart's commands are written for a POSIX shell or PowerShell; a reader on
  Windows `cmd.exe` would need `copy .env.example .env` instead.
- **Afterwards,** `docker compose down` ran from the clone, and the clone folder was deleted.

## The chaos run

[`chaos-run/`](chaos-run/) is copied unchanged (checked with `diff -r`) from the clone's
`evidence/chaos/2026-12-14T12-10-24-121Z-seed-512036322/`. [`chaos-run/check.txt`](chaos-run/check.txt) holds the report.
After this run the default report path moved to `evidence/runs/chaos/` (D93); nothing was re-run.

- **Stamp:** code `b64d75c`. Standard family, seed 512036322 (drawn by the run), 100 jobs, 4 workers, 150 s.
- **Faults:** 16 kills with restarts; worker 4 frozen from 85.8 s to 130.8 s.
- **Recovery:**
  - 11 crash requeues before the intent.
  - 2 jobs killed after their intent; recovery claimed each to verify, and both were found `already_done`.
  - The frozen worker woke into a lost lease, and its heartbeat aborted the run (`heartbeatLeaseLost x1`,
    `runAbortedOnLostLease x1`).
- **Ledger oracle:** ok = 100. DUPLICATE, MISSING_COMMIT, UNRECORDED_COMMIT, MISMATCH, LOST, PENDING and ORPHAN are
  all 0. 100/100 settled, 0 `needs_human`.
- **Traces:** 100/100 read back from Jaeger, 1,880 spans, 0 orphan spans.
- **Memory:** the whole stack peaked at 1,442.9 MiB of the VM's 3,920 MiB; nothing was killed for memory.
- **Credentials:** the evidence credential gate found no `.env.example` credential value in this folder.

## Grafana and Jaeger

[`07-ui-check.txt`](07-ui-check.txt) has two parts, each written by a Playwright script kept here
([`ui-check.ts`](ui-check.ts), [`ui-check-jaeger.ts`](ui-check-jaeger.ts)) and run from the clone with the stack up.

1. **`ui-check.ts`:**
   - `http://127.0.0.1:3000/` and `/api/health` answered HTTP 200, and so did `http://127.0.0.1:16686/`.
   - The Grafana home page is the "rote fleet" dashboard: 16 panels and no login form
     ([`grafana-home.png`](grafana-home.png)).
   - Its Jaeger step opened `/search?service=rote-api&limit=20` directly. That URL carries no time range, and
     Jaeger 2.23's search refused it: "400 Bad Request: min and max start time are required"
     ([`jaeger-search-deep-link-400.png`](jaeger-search-deep-link-400.png)). The script checked only the page title
     and the service name, so it **printed PASS while the page showed the error**.
2. **`ui-check-jaeger.ts`** takes the path the README describes instead:
   - open `http://127.0.0.1:16686`;
   - choose the service `rote-api`;
   - click Find Traces.

   Jaeger listed **20 traces**, with no error ([`jaeger-search.png`](jaeger-search.png)). This script checks for
   Jaeger's error banner, and fails if it is shown.

Neither the README nor `docs/OPERATING.md` gives a search URL; both say to choose the service, or open
`/trace/<trace id>`, which chaos itself reads for every job.
