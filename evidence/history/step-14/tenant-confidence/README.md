# Tenant confidence before and after the reranked overrides (Step 14, reviewer decision 1, D77)

`scripts/evidence-tenant-confidence.ts` runs `member-lookup`, `transfer` and `transfer-history-lookup` on tenants a, b
and c through `invokeCapability` (the worker's path) against the mock bank, reads each run's confidence from its own
evidence log, and checks the ledger by script.

| Folder | Overrides | Gate | Confidence (member-lookup / transfer / lookup) | Result |
| --- | --- | --- | --- | --- |
| `before/` | the committed ones before Step 14 | the committed `status/` | a: 1 / 1 / 1; b: **0.667** / 1 / 1; c: **0 / 0 / 0.1** | PASS (confidence reported, not judged) |
| `after/` | reranked (tenant-b member-lookup; tenant-c all three) | pre-approval: `approveUnattended`, a throwaway status dir | 1 everywhere | PASS, judged against 0.8 |
| `approved/` | reranked | the committed `status/`, after `rote catalog approve` | 1 everywhere | PASS, judged against 0.8 |

Each folder has `check.txt` (the verdict), `output.txt`, `results.json` (status, confidence and drift per run),
`ledger.json` and `approval.txt` (the gate's decision for every capability and tenant before the run).

Screenshots: only `approved/runs/08-transfer-tenant-c/` keeps its PNGs (the canonical run: a tenant-c transfer at
confidence 1 on the hostile markup). The other runs keep their `run.jsonl`; their PNGs were deleted before committing
(13a's evidence rule).

The finding the "before" run records: a (capability, tenant) whose healthy runs score below 0.8 would open the circuit
breaker's confidence trigger with nothing broken. tenant-b's `member-lookup` (0.667) was found by this script; the plan
had named only tenant-c.
