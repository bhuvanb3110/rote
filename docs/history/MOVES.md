# Where the files moved (the repo tidy)

The repo tidy moved files only (`git mv`, so `git log --follow` traces each one), made by [`scripts/tidy.ts`](../../scripts/tidy.ts).
Every Markdown link was rewritten by the same script. A path written in an older record (a commit message, a code
comment, a log inside the evidence) is the path of its time: find its new place in this table. The most specific
row wins: `evidence/step-14/breaker-demo-hard/` is in `evidence/proof/`, the rest of `evidence/step-14/` in
`evidence/history/`.

| Old path | New path |
| --- | --- |
| `evidence/chaos/day2-exit-final` | `evidence/proof/chaos-20-seeds` |
| `evidence/step-11/day2-exit-final-check.txt` | `evidence/proof/chaos-20-seeds-recount/recount.txt` |
| `evidence/step-11/check-day2-exit-final.mjs` | `evidence/proof/chaos-20-seeds-recount/recount.mjs` |
| `evidence/crash-matrix/step-10-production-30-10` | `evidence/proof/crash-matrix-30s-10s` |
| `evidence/step-16/crash-matrix` | `evidence/proof/crash-matrix-5s-2s` |
| `evidence/step-14/breaker-demo-hard` | `evidence/proof/breaker/demo-hard` |
| `evidence/step-14/breaker-demo-hard-no-breaker` | `evidence/proof/breaker/demo-hard-no-breaker` |
| `evidence/step-14/breaker-demo-drift` | `evidence/proof/breaker/demo-drift` |
| `evidence/step-14/chaos-standard-seed-14` | `evidence/proof/breaker/chaos-standard-seed-14` |
| `evidence/step-14/chaos-bank-fault-kills-seed-14` | `evidence/proof/breaker/chaos-bank-fault-kills-seed-14` |
| `evidence/load-test` | `evidence/proof/load-test` |
| `evidence/zombie-window-limit` | `evidence/proof/zombie-window-limit` |
| `evidence/settle-vs-history-lag` | `evidence/proof/settle-vs-history-lag` |
| `evidence/verify-bank-outage-30s` | `evidence/proof/verify-bank-outage-30s` |
| `evidence/chaos/bank-fault-kills-seed-41379566` | `evidence/proof/bank-fault-kills-seed-41379566` |
| `evidence/chaos/bank-fault-kills-seed-41379566-after-d57` | `evidence/proof/bank-fault-kills-seed-41379566-after-fix` |
| `evidence/step-13c/chaos-telemetry-stopped-seed-2079684057` | `evidence/proof/telemetry-failure/chaos-telemetry-stopped-seed-2079684057` |
| `evidence/step-13a/crash-matrix-telemetry-dead` | `evidence/proof/telemetry-failure/crash-matrix-telemetry-dead` |
| `evidence/README.md` | `evidence/history/README.md` |
| `evidence/catalog-agent-invoke` | `evidence/history/catalog-agent-invoke` |
| `evidence/chaos` | `evidence/history/chaos` |
| `evidence/clean-clone-check` | `evidence/history/clean-clone-check` |
| `evidence/confidence-approval-gate` | `evidence/history/confidence-approval-gate` |
| `evidence/crash-matrix` | `evidence/history/crash-matrix` |
| `evidence/discovery-member-lookup` | `evidence/history/discovery-member-lookup` |
| `evidence/escalation-handoff` | `evidence/history/escalation-handoff` |
| `evidence/fleet-day1-exit` | `evidence/history/fleet-day1-exit` |
| `evidence/fleet-day1-exit-oracle` | `evidence/history/fleet-day1-exit-oracle` |
| `evidence/mutation-check` | `evidence/history/mutation-check` |
| `evidence/replay-business-outcome` | `evidence/history/replay-business-outcome` |
| `evidence/replay-hostile-tenant` | `evidence/history/replay-hostile-tenant` |
| `evidence/replay-success` | `evidence/history/replay-success` |
| `evidence/replay-tenant-b` | `evidence/history/replay-tenant-b` |
| `evidence/screenshot-flake-fix` | `evidence/history/screenshot-flake-fix` |
| `evidence/step-04-replay-fleet` | `evidence/history/step-04-replay-fleet` |
| `evidence/step-05-queue` | `evidence/history/step-05-queue` |
| `evidence/step-06` | `evidence/history/step-06` |
| `evidence/step-07` | `evidence/history/step-07` |
| `evidence/step-08` | `evidence/history/step-08` |
| `evidence/step-09` | `evidence/history/step-09` |
| `evidence/step-10` | `evidence/history/step-10` |
| `evidence/step-10b` | `evidence/history/step-10b` |
| `evidence/step-11` | `evidence/history/step-11` |
| `evidence/step-12` | `evidence/history/step-12` |
| `evidence/step-12b` | `evidence/history/step-12b` |
| `evidence/step-12c` | `evidence/history/step-12c` |
| `evidence/step-13a` | `evidence/history/step-13a` |
| `evidence/step-13b` | `evidence/history/step-13b` |
| `evidence/step-13c` | `evidence/history/step-13c` |
| `evidence/step-14` | `evidence/history/step-14` |
| `evidence/step-15` | `evidence/history/step-15` |
| `evidence/step-16` | `evidence/history/step-16` |
| `evidence/step-17` | `evidence/history/step-17` |
| `evidence/transfer-history-lookup-1.2.0` | `evidence/history/transfer-history-lookup-1.2.0` |
| `evidence/transfer-replay` | `evidence/history/transfer-replay` |
| `evidence/transfer-replay-1.1.0` | `evidence/history/transfer-replay-1.1.0` |
| `docs/plans` | `docs/history/plans` |
| `docs/REPO_NOTES.md` | `docs/history/REPO_NOTES.md` |
