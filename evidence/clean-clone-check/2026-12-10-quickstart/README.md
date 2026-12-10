# Quickstart from a fresh clone (2026-12-10)

**RESULT: PASS.** The README's Quickstart was run verbatim, from a fresh clone of branch `docs/readme` at `d6c3cc8`,
in a new folder outside the repo (`C:\Users\hp\rote-quickstart-check`). Every command exited 0, and the chaos run
ended `RESULT: PASS`: 100/100 ok, 0 DUPLICATE, 0 LOST. Grafana and Jaeger both answered HTTP 200 and showed the run.
No README step was wrong or missing. The earlier clean-clone check (`../README.md`, an older README at `9d38bb2`) is
kept as it was.

Run on the builder's Windows laptop (PowerShell 5.1, Docker Desktop, 8 GB). Versions are in [`versions.txt`](versions.txt):
Node v25.9.0, npm 11.0.0, git 2.54.0, Docker 29.9.3, Compose v5.7.0.

## The commands

| # | Command | Log | Exit | Wall |
| --- | --- | --- | --- | --- |
| 1 | `git clone --branch docs/readme https://github.com/bhuvanb3110/rote.git` | [`01-git-clone.txt`](01-git-clone.txt) | 0 | 9.9 s |
| 2 | `cd rote` | [`02-cd-rote.txt`](02-cd-rote.txt) (HEAD `d6c3cc8`) | 0 | — |
| 3 | `npm ci` | [`03-npm-ci.txt`](03-npm-ci.txt) (0 vulnerabilities) | 0 | 8.0 s |
| 4 | `cp .env.example .env` | [`04-cp-env.txt`](04-cp-env.txt) | 0 | 0 s |
| 5 | `docker compose up -d --build` | [`05-compose-up.txt`](05-compose-up.txt) | 0 | 31.5 s |
| 6 | `npm run chaos -- --observability --keep-up` | [`06-chaos.txt`](06-chaos.txt) | 0 | 203.9 s |
| 7 | Grafana and Jaeger, the README's two URLs | [`07-ui-check.txt`](07-ui-check.txt), [`grafana-home.png`](grafana-home.png), [`jaeger-search.png`](jaeger-search.png) | — | — |
| 8 | `docker compose down` | [`08-compose-down.txt`](08-compose-down.txt) | 0 | — |

- **Command 1** is the README's command plus `--branch docs/readme`, because the branch was not merged yet and a plain
  clone would have tested `main`. Every other command is exactly as the README prints it.
- **Before the run**, the repo's own (stopped) containers were removed with `docker compose down`
  ([`00-repo-stack-down.txt`](00-repo-stack-down.txt)). The Compose project is named `rote` in both trees, so this
  gave the clone fresh containers and an empty Prometheus. The named `pgdata` volume was kept; chaos resets the queue
  tables and the bank's ledger before it starts.
- **How it was invoked.** Each command ran through `cmd /c` with its output in its log. The first attempt was stopped
  by the session's command time limit, so the run was split: commands 1–4 in one call, then 5, then 6 in the
  background with its log polled. That attempt left nothing behind: no containers ran, and its partial clone was
  deleted before this run.
- **Afterwards,** `docker compose down` ran from the clone, and the clone folder was deleted.

## The chaos run

[`chaos-run/`](chaos-run/) is copied unchanged from the clone's `evidence/chaos/2026-12-10T04-44-27-261Z-seed-1579113541/`.
[`chaos-run/check.txt`](chaos-run/check.txt) holds the report.

- **Stamp:** code `d6c3cc8`. Standard family, seed 1579113541 (drawn by the run), 100 jobs, 4 workers, 150 s.
- **Faults:** 13 kills with restarts; worker 1 frozen from 73.3 s to 118.3 s.
- **Recovery:** 10 crash requeues before the intent. The frozen worker was holding a job in `committing`, so
  recovery claimed it to verify, read `[0, 0]`, and resubmitted it. The reconcile pass then read 1 row
  (`reconciled[1]`). The frozen worker woke into a lost lease, and its heartbeat aborted the run
  (`heartbeatLeaseLost x1`, `runAbortedOnLostLease x1`).
- **Ledger oracle:** ok = 100. DUPLICATE, MISSING_COMMIT, UNRECORDED_COMMIT, MISMATCH, LOST, PENDING and ORPHAN are
  all 0. 100/100 settled, 0 `needs_human`.
- **Traces:** 100/100 read back from Jaeger, 1,881 spans. There were 13 orphan spans on 1 job, all explained by a
  kill in the after-completion export window; 0 unexplained.
- **Memory:** the whole stack peaked at 1,641.2 MiB of the VM's 3,920 MiB; nothing was killed for memory.

## Grafana and Jaeger

[`07-ui-check.txt`](07-ui-check.txt), written by a Playwright script with the stack still up after the run:
- `http://127.0.0.1:3000/` and `/api/health`: HTTP 200. The page title is "rote fleet - Dashboards - Grafana".
- `http://127.0.0.1:16686/`: HTTP 200. The page title is "Jaeger UI".
- `GET /api/traces?service=rote-api` on Jaeger answered 404 from outside the UI. That probe is not part of the
  README; the UI's search (the screenshot) lists the run's traces. Chaos reads each trace by id, as above.

The screenshots:
- [`grafana-home.png`](grafana-home.png): the "rote fleet" home dashboard, no login. Workers alive dips with the kills,
  a `resubmitted / recovered` recovery is shown, and duplicates, illegal transitions and abandoned reconciles read 0.
- [`jaeger-search.png`](jaeger-search.png): the search for service `rote-api`. It lists 20 traces, each spanning
  `rote-api` and `rote-worker`.

The evidence credential gate passed on this folder: 31 files, no `ROTE_CRED_*` value.
