// The probe's worker SIGKILLed after Submit (docs/history/plans/step-14.md section 6, the race table; reviewer decision 6),
// with REAL worker processes (src/testing/workerProcess.ts, D53), the in-process mock bank and the ledger oracle (D32).
//
// The (transfer, tenant-a) breaker starts open and already cooled. A fault worker dequeues the first job, which claims
// it as the probe (half_open), clicks Submit and kills itself. A clean worker's recovery verifies that job in the
// bank's history (T6.4 -> already_done): it ends without its own T4, so the same worker's sweep reopens the breaker
// (probe_lost) with a fresh 2 s cooldown. Then the second job becomes the next probe, succeeds at confidence 1, and
// closes it. Expected: exactly one ledger row per job, oracle PASS, and the events
//   open -> half_open (cooldown_elapsed, job 1), half_open -> open (probe_lost, job 1),
//   open -> half_open (cooldown_elapsed, job 2), half_open -> closed (probe_succeeded, job 2).
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetLedger } from "../../mock-app/data.js";
import { findCapability } from "../catalog/registry.js";
import { jobSettled } from "../fleet/stateMachine.js";
import { checkLedger, fetchLedger, readJobs } from "../oracle/index.js";
import { enqueue } from "../queue/index.js";
import { createTestSchema, type TestSchema } from "../queue/testDb.js";
import { BANK, closeBank, listenBank, runFaultWorker, startWorker, stopWorker, workerEnv } from "../testing/workerProcess.js";

let bank: Server;
let dir: string;
let db: TestSchema;

beforeAll(async () => {
  bank = await listenBank();
  dir = await mkdtemp(path.join(tmpdir(), "rote-breaker-probe-"));
  db = await createTestSchema("breaker_probe", { max: 4 });
});
afterAll(async () => {
  await db?.drop();
  if (bank) await closeBank(bank);
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("the probe's worker killed after Submit (real worker processes)", () => {
  it("probe_lost reopens the breaker; the next probe closes it; one ledger row per job, oracle PASS", async () => {
    resetLedger();
    const capability = (await findCapability("transfer"))!;
    await db.pool.query(
      `INSERT INTO breakers (capability_id, tenant_id, state, consecutive_failures, opened_at, open_until, opened_count, last_reason)
       VALUES ('transfer', 'tenant-a', 'open', 5, now(), now() - interval '1 millisecond', 1, 'consecutive_failures')`,
    );
    const jobs = [];
    for (const n of [1, 2]) {
      const { job } = await enqueue(db.pool, { capability, tenantId: "tenant-a", idempotencyKey: `breaker-probe-${n}`, params: { memberId: "10001", toMemberId: "10002", amount: "1.00" } });
      jobs.push(job);
      await new Promise((r) => setTimeout(r, 5)); // created_at order: job 1 is the first probe
    }
    const base = workerEnv(db, {
      ROTE_LEASE_SECONDS: "5",
      ROTE_HEARTBEAT_SECONDS: "2",
      ROTE_VERIFY_SETTLE_MS: "1000",
      ROTE_RECONCILE_MARGIN_SECONDS: "1",
      ROTE_BREAKER_COOLDOWN_SECONDS: "2",
      ROTE_EVIDENCE_DIR: path.join(dir, "worker-evidence"),
      OTEL_EXPORTER_OTLP_ENDPOINT: "",
      ROTE_METRICS_PORT: "",
    });
    const fault = await runFaultWorker(base, "after-submit", path.join(dir, "fault.log"), 120_000, "fault-probe");
    expect(fault.fired, `the fault worker: ${fault.exit}`).toBe(true);
    // The kill left the breaker half-open on job 1.
    expect((await db.pool.query("SELECT state, probe_job_id FROM breakers")).rows).toEqual([{ state: "half_open", probe_job_id: jobs[0]!.id }]);

    const clean = startWorker({ ...base, ROTE_WORKER_ID: "clean-probe" }, path.join(dir, "clean.log"));
    let drainTimedOut = false;
    try {
      const deadline = Date.now() + 150_000;
      for (;;) {
        const current = await readJobs(db.pool, jobs.map((j) => j.id));
        const state = (await db.pool.query<{ state: string }>("SELECT state FROM breakers")).rows[0]?.state;
        if (current.every((j) => jobSettled(j)) && state === "closed") break;
        if (Date.now() > deadline) {
          drainTimedOut = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    } finally {
      await stopWorker(clean);
    }
    expect(drainTimedOut).toBe(false);

    const finals = await readJobs(db.pool, jobs.map((j) => j.id));
    expect(finals.map((j) => [j.state, j.outcome])).toEqual([
      ["succeeded", "already_done"],
      ["succeeded", "success"],
    ]);
    const memos = new Set(finals.map((j) => j.memo_key));
    const ledger = (await fetchLedger(BANK)).filter((row) => memos.has(row.memo));
    expect(ledger).toHaveLength(2);
    const report = checkLedger({ jobs: finals, ledger, drainTimedOut });
    expect(report.pass, report.text).toBe(true);

    const events = (await db.pool.query("SELECT from_state, to_state, reason, job_id FROM breaker_events ORDER BY id")).rows;
    expect(events).toEqual([
      { from_state: "open", to_state: "half_open", reason: "cooldown_elapsed", job_id: jobs[0]!.id },
      { from_state: "half_open", to_state: "open", reason: "probe_lost", job_id: jobs[0]!.id },
      { from_state: "open", to_state: "half_open", reason: "cooldown_elapsed", job_id: jobs[1]!.id },
      { from_state: "half_open", to_state: "closed", reason: "probe_succeeded", job_id: jobs[1]!.id },
    ]);
    expect((await db.pool.query("SELECT opened_count FROM breakers")).rows).toEqual([{ opened_count: 2 }]);
  }, 300_000);
});
