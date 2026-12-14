# Step 14 evidence: the circuit breaker per (capability, tenant)

All runs on commit `667d497`, on the 8 GB laptop, unless a folder says otherwise. Every result below was written by
the script that ran it; each folder's `check.txt` is that script's own report.

| Run | Result | Folder |
| --- | --- | --- |
| Breaker demo, `--mode hard` (tenant-b's Transfer button renamed for 74.0 s) | PASS, all 7 judge items: first open after 5 failed attempts (bound 6), 6 in all, 0 failed jobs, tenants a and c kept completing, closed by `probe_succeeded`, oracle clean, cap 2/2. Grafana screenshot taken while open | [breaker-demo-hard](../../proof/breaker/demo-hard/check.txt) |
| The counterfactual, `--mode hard --no-breaker --break-for 74s` | recorded: 75 failed attempts, **16 failed jobs**; oracle clean, cap 2/2 | [breaker-demo-hard-no-breaker](../../proof/breaker/demo-hard-no-breaker/check.txt) |
| Breaker demo, `--mode drift` (tenant-b served the hostile markup for 72.6 s) | PASS, all 7: opened on `low_confidence` (rolling 0.783) with 0 failed attempts; reopened once on `probe_low_confidence`; closed after the break | [breaker-demo-drift](../../proof/breaker/demo-drift/check.txt) |
| Chaos `standard`, seed 14, 100 jobs, `--observability` | PASS: 0 breaker opens; 15 orphan spans, all explained; 0 duplicates, 0 lost | [chaos-standard-seed-14](../../proof/breaker/chaos-standard-seed-14/check.txt) |
| Chaos `bank-fault-kills`, seed 14 | PASS: three `transfer` breakers open → half_open → closed; 100/100 succeeded; 0 duplicates, 0 lost | [chaos-bank-fault-kills-seed-14](../../proof/breaker/chaos-bank-fault-kills-seed-14/check.txt) |
| Crash matrix, 5 s lease / 2 s heartbeat | 23/23 | [crash-matrix](crash-matrix/matrix.md) |
| Mutation check | 17/17 caught (mutant 17: a half-open breaker admits every job) | [mutation-check](mutation-check/report.md) |
| `npm test` | 91 files, 974/974, four times (one before the push, three at the end); no flake | [prepush](npm-test-667d497-prepush.txt), [1](npm-test-final-1.txt), [2](npm-test-final-2.txt), [3](npm-test-final-3.txt) |
| `typecheck`, `tsc -p tsconfig.json --noEmit`, `check:links`, `npm audit` | all exit 0; 0 vulnerabilities | [static-checks.txt](static-checks.txt) |
| Tenant confidence before and after the overrides (commit `ef68e00`) | every (capability, tenant) scores 1 after the re-approval | [tenant-confidence](tenant-confidence/) |
