// The breaker inside T4, T5 and the recovery sweep, against real Postgres (docs/history/plans/step-14.md section 6, the race
// table; reviewer decisions 3 and 6). The pure decisions are tested in src/fleet/breaker*.test.ts; here: that the
// signal is written in the completion's own transaction, only when the fenced write matched, with the breaker row
// taken last, and that a probe that ends by any other path reopens the breaker.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Capability } from "../artifact/index.js";
import { dequeue, dequeueWithInfo, enqueue, operatorCloseBreaker, recordBreakerSignal, type BreakerKey, type JobRow, type Pool } from "../queue/index.js";
import { createTestSchema, resetQueueTables, type TestSchema } from "../queue/testDb.js";
import { breakerSignalFor, type BreakerConfig, type BreakerSignal } from "../fleet/breaker.js";
import { jobOutcomeFor, type JobOutcome } from "../fleet/stateMachine.js";
import { completeJob } from "./complete.js";
import { completeIntoVerify } from "./verifySql.js";
import { createRecoverySweep, recoverOne } from "./recover.js";

const CAP = {
  id: "cap",
  inputs: [{ name: "memberId", type: "string", required: true, redact: false, description: "m" }],
  steps: [],
} as unknown as Pick<Capability, "id" | "inputs" | "steps">;
const KEY: BreakerKey = { capabilityId: "cap", tenantId: "tenant-a" };
const CFG: BreakerConfig = { failures: 2, cooldownSeconds: 600, window: 3, minSamples: 2, confidenceThreshold: 0.8 };

let db: TestSchema;
let pool: Pool;

beforeAll(async () => {
  db = await createTestSchema("worker_breaker");
  pool = db.pool;
});
afterAll(async () => {
  await db?.drop();
});
beforeEach(async () => {
  await resetQueueTables(pool);
});

const success = { status: "success" as const, outputs: { confirmationRef: "TXN-000001" }, evidenceRef: "evidence://x" };
const failure = { status: "failure" as const, atStepId: "s", expected: "e", observed: "o", category: "unexpected-state" as const, evidenceRef: "e" };
const noMember = { status: "business_outcome" as const, code: "NO_SUCH_MEMBER", detail: "No such member", evidenceRef: "e" };

const FAILED = jobOutcomeFor({ kind: "result", result: failure }, { attempt: 3, maxAttempts: 3, irreversibleStarted: false });
const SUCCEEDED = jobOutcomeFor({ kind: "result", result: success }, { attempt: 1, maxAttempts: 3, irreversibleStarted: false });
const UNCERTAIN = jobOutcomeFor({ kind: "thrown", error: new Error("bank 502 after Submit"), aborted: false }, { attempt: 1, maxAttempts: 3, irreversibleStarted: true });

async function enqueueOne(): Promise<void> {
  await enqueue(pool, { capability: CAP, tenantId: "tenant-a", idempotencyKey: `k-${Math.random()}`, params: { memberId: "1" }, maxAttempts: 3 });
}
async function leased(): Promise<JobRow> {
  await enqueueOne();
  const job = await dequeue(pool, { workerId: "w1", leaseSeconds: 300 });
  if (!job) throw new Error("no job");
  return job;
}
const complete = (job: JobRow, outcome: JobOutcome, signal: BreakerSignal | null, workerId = "w1") =>
  completeJob(pool, { jobId: job.id, fencingToken: job.fencing_token, workerId, outcome, ...(signal ? { breaker: { signal, config: CFG } } : {}) });
const breaker = async () => (await pool.query("SELECT * FROM breakers WHERE capability_id = $1 AND tenant_id = $2", [KEY.capabilityId, KEY.tenantId])).rows[0];
const events = async () => (await pool.query("SELECT from_state, to_state, reason, job_id, worker_id FROM breaker_events ORDER BY id")).rows;

/** Open the breaker with K failures, cool it, and lease its probe. */
async function probe(): Promise<JobRow> {
  for (let i = 0; i < CFG.failures; i++) await complete(await leased(), FAILED, { kind: "failure" });
  await pool.query("UPDATE breakers SET open_until = now() - interval '1 millisecond'");
  await enqueueOne();
  const got = await dequeueWithInfo(pool, { workerId: "w-probe", leaseSeconds: 300, breakerConfig: CFG });
  expect(got?.probe?.transition).toEqual({ from: "open", to: "half_open", reason: "cooldown_elapsed" });
  return got!.job;
}

describe("T4 records the run's signal in its own transaction (D76)", () => {
  it("K failures open the breaker: one opened event, opened_count 1, open_until from the database clock", async () => {
    const first = await complete(await leased(), FAILED, { kind: "failure" });
    expect(first).toEqual({ recorded: true, breaker: null });
    expect(await breaker()).toMatchObject({ state: "closed", consecutive_failures: 1 });
    const job = await leased();
    const second = await complete(job, FAILED, { kind: "failure" });
    expect(second).toMatchObject({ recorded: true, breaker: { ...KEY, jobId: job.id, transition: { from: "closed", to: "open", reason: "consecutive_failures" } } });
    const b = await breaker();
    expect(b).toMatchObject({ state: "open", consecutive_failures: 2, opened_count: 1, last_reason: "consecutive_failures" });
    const cooldown = (b.open_until.getTime() - b.opened_at.getTime()) / 1000;
    expect(cooldown).toBeCloseTo(CFG.cooldownSeconds, 3);
    expect(await events()).toEqual([{ from_state: "closed", to_state: "open", reason: "consecutive_failures", job_id: job.id, worker_id: "w1" }]);
  });

  it("a success in between resets the count, and so does a business outcome (a healthy bank answered: reviewer decision 3)", async () => {
    await complete(await leased(), FAILED, { kind: "failure" });
    await complete(await leased(), SUCCEEDED, { kind: "success", confidence: 1 });
    expect(await breaker()).toMatchObject({ state: "closed", consecutive_failures: 0, recent_confidence: [1] });
    await complete(await leased(), FAILED, { kind: "failure" });
    const business = jobOutcomeFor({ kind: "result", result: noMember }, { attempt: 1, maxAttempts: 3, irreversibleStarted: false });
    expect(business.state).toBe("business_outcome");
    const signal = breakerSignalFor(business, 1);
    expect(signal).toEqual({ kind: "success", confidence: 1 });
    expect(await complete(await leased(), business, signal)).toEqual({ recorded: true, breaker: null });
    expect(await breaker()).toMatchObject({ state: "closed", consecutive_failures: 0, recent_confidence: [1, 1] });
  });

  it("without the breaker input (ROTE_BREAKER=off, every older call site) T4 writes no breaker row", async () => {
    expect(await complete(await leased(), FAILED, null)).toEqual({ recorded: true });
    expect(await breaker()).toBeUndefined();
  });

  it("two K-th failures at once: B2's row lock serializes them; one opened event, opened_count 1", async () => {
    await complete(await leased(), FAILED, { kind: "failure" }); // cf 1 of 2
    const [a, b] = [await leased(), await leased()];
    // a's completion holds the breaker row (inside an open transaction) while b's T4 blocks on B2.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE jobs SET state = 'failed', outcome = 'failure', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1", [a.id]);
      const opened = await recordBreakerSignal(client, KEY, a.id, { kind: "failure" }, { workerId: "w1", config: CFG });
      expect(opened?.transition.to).toBe("open");
      let settled = false;
      const pending = complete(b, FAILED, { kind: "failure" }).then((r) => {
        settled = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false); // blocked on the breaker row
      await client.query("COMMIT");
      expect(await pending).toEqual({ recorded: true, breaker: null }); // it reads `open`: a straggler, no transition
    } finally {
      client.release();
    }
    expect(await breaker()).toMatchObject({ state: "open", opened_count: 1 });
    expect((await events()).map((e) => e.reason)).toEqual(["consecutive_failures"]);
  });

  it("a fenced-out T4 (lease_lost) and an illegal_transition write nothing to the breaker", async () => {
    const lost = await leased();
    await pool.query("UPDATE jobs SET fencing_token = fencing_token + 1 WHERE id = $1", [lost.id]);
    expect(await complete(lost, FAILED, { kind: "failure" })).toMatchObject({ recorded: false, reason: "lease_lost" });
    const illegal = await leased();
    await pool.query("UPDATE jobs SET state = 'committing', commit_intent_at = now() WHERE id = $1", [illegal.id]);
    const requeue = jobOutcomeFor({ kind: "result", result: failure }, { attempt: 1, maxAttempts: 3, irreversibleStarted: false });
    expect(requeue.state).toBe("queued");
    expect(await complete(illegal, requeue, { kind: "failure" })).toMatchObject({ recorded: false, reason: "illegal_transition" });
    expect(await breaker()).toBeUndefined();
    expect(await events()).toEqual([]);
  });

  it("T5: an error after Submit is a failure for the breaker (reviewer decision 3) although the job goes to verify", async () => {
    expect(UNCERTAIN.state).toBe("verifying");
    expect(breakerSignalFor(UNCERTAIN, undefined)).toEqual({ kind: "failure" });
    for (let i = 0; i < CFG.failures; i++) {
      const job = await leased();
      const moved = await completeIntoVerify(pool, { jobId: job.id, fencingToken: job.fencing_token, workerId: "w1", leaseSeconds: 300, outcome: UNCERTAIN, breaker: { signal: { kind: "failure" }, config: CFG } });
      expect(moved.recorded).toBe(true);
      // Let the verifying job leave the tenant's slot (the verify phase is not under test here).
      await pool.query("UPDATE jobs SET state = 'succeeded', outcome = 'already_done', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1", [job.id]);
      if (i === CFG.failures - 1 && moved.recorded) expect(moved.breaker?.transition).toEqual({ from: "closed", to: "open", reason: "consecutive_failures" });
    }
    expect(await breaker()).toMatchObject({ state: "open", consecutive_failures: 2 });
  });
});

describe("the probe", () => {
  it("its own success closes the breaker and clears the window; a confidence below θ reopens it (probe_low_confidence)", async () => {
    const p = await probe();
    expect(await complete(p, SUCCEEDED, { kind: "success", confidence: 1 }, "w-probe")).toMatchObject({ breaker: { transition: { from: "half_open", to: "closed", reason: "probe_succeeded" } } });
    expect(await breaker()).toMatchObject({ state: "closed", probe_job_id: null, probe_started_at: null, opened_at: null, consecutive_failures: 0, recent_confidence: [] });

    await resetQueueTables(pool);
    const q = await probe();
    expect(await complete(q, SUCCEEDED, { kind: "success", confidence: 0.5 }, "w-probe")).toMatchObject({ breaker: { transition: { from: "half_open", to: "open", reason: "probe_low_confidence" } } });
    expect(await breaker()).toMatchObject({ state: "open", opened_count: 2 });
  });

  it("requeued after a crash before the intent (T6.1), it stays the probe: not lost, dispatched again", async () => {
    const p = await probe();
    await pool.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [p.id]);
    expect((await recoverOne(pool, { workerId: "w-rec", leaseSeconds: 300 }))?.action.label).toBe("T6.1");
    const sweep = createRecoverySweep({ pool, workerId: "w-rec", leaseSeconds: 300, breaker: CFG });
    await sweep();
    expect(await breaker()).toMatchObject({ state: "half_open", probe_job_id: p.id });
    const again = await dequeueWithInfo(pool, { workerId: "w2", leaseSeconds: 300, breakerConfig: CFG });
    expect(again).toMatchObject({ job: { id: p.id, attempt: 2 }, probe: null });
  });

  it("at the crash cap (T6.2 failed) it is lost: the next sweep reopens the breaker (probe_lost, reviewer decision 6)", async () => {
    const p = await probe();
    await pool.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second', crashes = max_crashes - 1 WHERE id = $1", [p.id]);
    const changes: unknown[] = [];
    const sweep = createRecoverySweep({ pool, workerId: "w-rec", leaseSeconds: 300, breaker: CFG, onBreakerChange: (c) => changes.push(c) });
    await sweep();
    expect((await pool.query("SELECT state FROM jobs WHERE id = $1", [p.id])).rows[0]).toEqual({ state: "failed" });
    expect(changes).toEqual([{ ...KEY, jobId: p.id, transition: { from: "half_open", to: "open", reason: "probe_lost" } }]);
    expect(await breaker()).toMatchObject({ state: "open", probe_job_id: null, opened_count: 2, last_reason: "probe_lost" });
    await sweep(); // nothing more to do
    expect((await events()).map((e) => e.reason)).toEqual(["consecutive_failures", "cooldown_elapsed", "probe_lost"]);
  });

  it("killed after the intent: T6.4 verifies it (still live, not lost); verified done without its own T4 -> lost", async () => {
    const p = await probe();
    await pool.query("UPDATE jobs SET state = 'committing', commit_intent_at = now(), lease_expires_at = now() - interval '1 second' WHERE id = $1", [p.id]);
    const sweep = createRecoverySweep({ pool, workerId: "w-rec", leaseSeconds: 300, breaker: CFG });
    const claim = await sweep();
    expect(claim).toMatchObject({ label: "T6.4" });
    expect(await breaker()).toMatchObject({ state: "half_open" }); // verifying is live
    await pool.query("UPDATE jobs SET state = 'succeeded', outcome = 'already_done', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1", [p.id]);
    await sweep();
    expect(await breaker()).toMatchObject({ state: "open", last_reason: "probe_lost" });
  });

  it("the sweep and the probe's own T4 at once: T4 holds the row, the sweep skips it, and no probe_lost is written", async () => {
    const p = await probe();
    const client = await pool.connect();
    try {
      // The probe's T4, mid-transaction: the job is already terminal (not live) and T4 holds the breaker row.
      await client.query("BEGIN");
      await client.query("UPDATE jobs SET state = 'succeeded', outcome = 'success', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1", [p.id]);
      await recordBreakerSignal(client, KEY, p.id, { kind: "success", confidence: 1 }, { workerId: "w-probe", config: CFG });
      const sweep = createRecoverySweep({ pool, workerId: "w-rec", leaseSeconds: 300, breaker: CFG });
      await sweep(); // SKIP LOCKED: does not wait, does not write
      await client.query("COMMIT");
      await sweep(); // now the row is closed: nothing to do
    } finally {
      client.release();
    }
    expect((await events()).map((e) => e.reason)).toEqual(["consecutive_failures", "cooldown_elapsed", "probe_succeeded"]);
  });

  it("an operator close while the probe runs: closed, and the probe's later T4 counts as an ordinary closed-state signal", async () => {
    const p = await probe();
    const closed = await operatorCloseBreaker(pool, KEY, "operator:test", "test: close during the probe", CFG);
    expect((await pool.query("SELECT note, worker_id FROM breaker_events WHERE reason = 'operator'")).rows).toEqual([{ note: "test: close during the probe", worker_id: "operator:test" }]);
    expect(closed.change?.transition).toEqual({ from: "half_open", to: "closed", reason: "operator" });
    expect(await complete(p, FAILED, { kind: "failure" }, "w-probe")).toEqual({ recorded: true, breaker: null });
    expect(await breaker()).toMatchObject({ state: "closed", consecutive_failures: 1 });
  });
});
