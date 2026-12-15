// The reconcile pass against real Postgres (docs/history/plans/step-10.md section 2; reviewer decisions 3 and 5;
// D50, D51), with a scripted lookup (the invokeLookup seam): T4 / T7 marking, R1's selection and its
// re-claim after a dead reconciler, R2 per decision, a stale R2, the batch's window, settled. The real
// lookup against the real bank is in reconcileBank.db.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Capability, ReplayResult } from "../artifact/index.js";
import { jobOutcomeFor, jobSettled, reconcileStatus, type JobOutcome, type LookupEnd, type VerifyDecision } from "../fleet/stateMachine.js";
import { dequeue, enqueue, JobRowSchema, type JobRow, type Pool } from "../queue/index.js";
import { createTestSchema, resetQueueTables, type TestSchema } from "../queue/testDb.js";
import { createRedactor, loadTenantCredentials } from "./credentials.js";
import { completeJob } from "./complete.js";
import { writeCommitIntent } from "./intent.js";
import { InMemoryCounters } from "./metrics.js";
import { recoverExpired } from "./recover.js";
import {
  claimReconcile,
  claimReconcileJob,
  parseDurationSeconds,
  reconcileWindow,
  runReconcilePhase,
  writeReconcileResult,
  type ReconcileClaim,
} from "./reconcile.js";
import type { VerifyContext } from "./verify.js";
import { completeIntoVerify, writeVerifyResult } from "./verifySql.js";
import { recovererOf } from "../telemetry/orphans.js";

const CAP = {
  id: "cap",
  inputs: [{ name: "memberId", type: "string", required: true, redact: false, description: "m" }],
  steps: [],
} as unknown as Pick<Capability, "id" | "inputs" | "steps">;
const LEASE = 30;
const DUE = 60;

let db: TestSchema;
let pool: Pool;

beforeAll(async () => {
  db = await createTestSchema("reconcile");
  pool = db.pool;
});
afterAll(async () => {
  await db?.drop();
});
beforeEach(async () => {
  await resetQueueTables(pool);
});

const row = async (id: string) => JobRowSchema.parse((await pool.query("SELECT * FROM jobs WHERE id = $1", [id])).rows[0]);
const phases = async (id: string) =>
  (await pool.query("SELECT fencing_token, worker_id, reason, decision, lookups, error FROM job_verifications WHERE job_id = $1 ORDER BY id", [id])).rows;
const dueIn = async (id: string) => (await pool.query<{ s: number }>("SELECT EXTRACT(EPOCH FROM reconcile_after - now())::float8 AS s FROM jobs WHERE id = $1", [id])).rows[0]!.s;
/** The reconcile is due now (the database clock moved past reconcile_after). */
const makeDue = (id: string) => pool.query("UPDATE jobs SET reconcile_after = now() - interval '1 second' WHERE id = $1", [id]);

const cuFailure: ReplayResult = { status: "failure", atStepId: "step-12", expected: "x", observed: "503", category: "unexpected-state", evidenceRef: "e", commitUncertain: { irreversibleStepId: "step-11", detail: "t" } };
const success = (ref: string): ReplayResult => ({ status: "success", outputs: { confirmationRef: ref }, evidenceRef: "e" });

/** A job taken through: attempt 1 intent + commit-uncertain -> T5 -> T7 resubmitted -> attempt 2 leased. */
async function resubmittedAndLeased(): Promise<JobRow> {
  const { job } = await enqueue(pool, { capability: CAP, tenantId: "tenant-a", idempotencyKey: `k-${Math.random()}`, params: { memberId: "1" } });
  const a1 = (await dequeue(pool, { workerId: "w1", leaseSeconds: LEASE }))!;
  await writeCommitIntent(pool, { jobId: a1.id, fencingToken: a1.fencing_token, workerId: "w1", leaseSeconds: LEASE });
  const outcome = jobOutcomeFor({ kind: "result", result: cuFailure }, { attempt: 1, maxAttempts: 3, irreversibleStarted: true });
  const moved = await completeIntoVerify(pool, { jobId: a1.id, fencingToken: a1.fencing_token, workerId: "w1", leaseSeconds: LEASE, outcome });
  if (!moved.recorded) throw new Error(moved.detail);
  const t7 = await writeVerifyResult(pool, {
    jobId: a1.id,
    fencingToken: moved.fencingToken,
    workerId: "w1",
    lookups: [0, 0],
    evidenceRefs: ["e", "e"],
    decision: { decision: "resubmitted", to: "queued", outcome: null, error: "verified not committed" },
    result: null,
    reconcileDueSeconds: DUE,
  });
  if (!t7.recorded) throw new Error(t7.detail);
  const a2 = (await dequeue(pool, { workerId: "w2", leaseSeconds: LEASE }))!;
  expect(a2).toMatchObject({ id: job.id, attempt: 2 });
  return a2;
}

/** ... and attempt 2 succeeded (T4): the job is marked for reconcile. */
async function succeededAfterResubmit(ref = "TXN-000002"): Promise<JobRow> {
  const a2 = await resubmittedAndLeased();
  const outcome = jobOutcomeFor({ kind: "result", result: success(ref) }, { attempt: 2, maxAttempts: 3, irreversibleStarted: true });
  expect(await completeJob(pool, { jobId: a2.id, fencingToken: a2.fencing_token, workerId: "w2", outcome, reconcileDueSeconds: DUE })).toEqual({ recorded: true });
  return row(a2.id);
}

/** A terminal outcome T4 writes from `running` (no commit intent in this attempt). */
const terminal = (state: "failed" | "business_outcome"): JobOutcome => ({
  state,
  outcome: state === "failed" ? "failure" : "business_outcome",
  error: state === "failed" ? "attempt 2 failed before anything irreversible" : "business_outcome NO_SUCH_RECIPIENT",
  result: null,
  attemptOutcome: state === "failed" ? "failure" : "business_outcome",
  commitUncertain: false,
});

/** ... or attempt 2 ended failed / business_outcome (T4) after the resubmit (D55): marked too. */
async function endedAfterResubmit(state: "failed" | "business_outcome" = "failed"): Promise<JobRow> {
  const a2 = await resubmittedAndLeased();
  expect(await completeJob(pool, { jobId: a2.id, fencingToken: a2.fencing_token, workerId: "w2", outcome: terminal(state), reconcileDueSeconds: DUE })).toEqual({ recorded: true });
  return row(a2.id);
}

/** Attempt 1 intent + commit-uncertain -> T5, then the verify's own decision (T7). */
async function verifiedOnce(decision: Exclude<VerifyDecision, { decision: "deferred" | "resubmitted" | "already_done" }>, maxAttempts = 1): Promise<JobRow> {
  const { job } = await enqueue(pool, { capability: CAP, tenantId: "tenant-a", idempotencyKey: `v-${Math.random()}`, params: { memberId: "1" }, maxAttempts });
  const a1 = (await dequeue(pool, { workerId: "w1", leaseSeconds: LEASE }))!;
  await writeCommitIntent(pool, { jobId: a1.id, fencingToken: a1.fencing_token, workerId: "w1", leaseSeconds: LEASE });
  const outcome = jobOutcomeFor({ kind: "result", result: cuFailure }, { attempt: 1, maxAttempts, irreversibleStarted: true });
  const moved = await completeIntoVerify(pool, { jobId: a1.id, fencingToken: a1.fencing_token, workerId: "w1", leaseSeconds: LEASE, outcome });
  if (!moved.recorded) throw new Error(moved.detail);
  const lookups = decision.decision === "escalated" ? [2] : [0, 0];
  const t7 = await writeVerifyResult(pool, { jobId: job.id, fencingToken: moved.fencingToken, workerId: "w1", lookups, evidenceRefs: lookups.map(() => "e"), decision, result: null, reconcileDueSeconds: DUE });
  if (!t7.recorded) throw new Error(t7.detail);
  return row(job.id);
}

const count = (n: number, ref = n > 0 ? "TXN-000001" : "No matching transfers."): LookupEnd => ({
  kind: "result",
  result: { status: "success", outputs: { matchingCount: String(n), firstMatchRef: ref }, evidenceRef: `evidence://fake-${n}` },
});
const unavailable: LookupEnd = { kind: "result", result: { status: "business_outcome", code: "BANK_UNAVAILABLE", detail: "System unavailable", evidenceRef: "evidence://503" } };
const garbled: LookupEnd = { kind: "result", result: { status: "success", outputs: { matchingCount: "lots" }, evidenceRef: "evidence://garbled" } };

function ctx(script: LookupEnd[], over: Partial<VerifyContext> = {}): VerifyContext & { metrics: InMemoryCounters; calls: number[] } {
  const credentials = loadTenantCredentials({ ROTE_CRED_TENANT_A_USERNAME: "fake-user-a-recon", ROTE_CRED_TENANT_A_PASSWORD: "fake-pass-a-recon" }, ["tenant-a"], ["username", "password"]);
  const calls: number[] = [];
  return {
    pool,
    workerId: "reconciler",
    leaseSeconds: LEASE,
    settleMs: 0,
    defer: { budgetSeconds: 600, backoffBaseSeconds: 5, backoffCapSeconds: 60 },
    getBrowser: async () => {
      throw new Error("the scripted lookup never needs a browser");
    },
    credentials,
    redact: createRedactor(credentials),
    evidenceBaseDir: "unused",
    invokeLookup: async ({ attempt }) => {
      calls.push(attempt);
      const next = script[attempt - 1];
      if (!next) throw new Error(`lookup ${attempt} was not scripted`);
      return next;
    },
    ...over,
    metrics: new InMemoryCounters(),
    calls,
  };
}

describe("marking (T4 / T6.2 / T7): a job that turns terminal after a [0, 0] verify gets reconcile_after = now() + lease + settle + margin (D50, D55)", () => {
  it("T4 succeeded after a resubmit: reconcile_after ~60 s out (database clock), reconciled_at NULL, not settled", async () => {
    const j = await succeededAfterResubmit();
    expect(j).toMatchObject({ state: "succeeded", attempt: 2, reconciled_at: null });
    expect(await dueIn(j.id)).toBeGreaterThan(DUE - 2);
    expect(await dueIn(j.id)).toBeLessThanOrEqual(DUE);
    expect(jobSettled(j)).toBe(false);
  });

  it("T4 succeeded on attempt 1 (no resubmit): no reconcile, settled at once", async () => {
    const { job } = await enqueue(pool, { capability: CAP, tenantId: "tenant-a", idempotencyKey: "plain", params: { memberId: "1" } });
    const a1 = (await dequeue(pool, { workerId: "w1", leaseSeconds: LEASE }))!;
    const outcome = jobOutcomeFor({ kind: "result", result: success("TXN-1") }, { attempt: 1, maxAttempts: 3, irreversibleStarted: true });
    await completeJob(pool, { jobId: a1.id, fencingToken: a1.fencing_token, workerId: "w1", outcome, reconcileDueSeconds: DUE });
    const j = await row(job.id);
    expect(j).toMatchObject({ state: "succeeded", reconcile_after: null });
    expect(jobSettled(j)).toBe(true);
  });

  it("T4 requeue after a resubmit (not terminal): no reconcile", async () => {
    const a2 = await resubmittedAndLeased();
    const outcome = jobOutcomeFor({ kind: "result", result: { ...cuFailure, commitUncertain: undefined } as ReplayResult }, { attempt: 2, maxAttempts: 3, irreversibleStarted: false });
    await completeJob(pool, { jobId: a2.id, fencingToken: a2.fencing_token, workerId: "w2", outcome, reconcileDueSeconds: DUE });
    expect(await row(a2.id)).toMatchObject({ state: "queued", reconcile_after: null });
  });

  it("D55: T4 FAILED or BUSINESS_OUTCOME after a resubmit: marked like a success (a zombie's late click would be an unrecorded commit); not settled", async () => {
    for (const state of ["failed", "business_outcome"] as const) {
      const j = await endedAfterResubmit(state);
      expect(j, state).toMatchObject({ state, attempt: 2, reconciled_at: null });
      expect(await dueIn(j.id)).toBeGreaterThan(DUE - 2);
      expect(jobSettled(j)).toBe(false);
    }
  });

  it("D55: T4 failed with no [0, 0] verify ever (a plain failure on the last attempt): no reconcile, settled", async () => {
    await enqueue(pool, { capability: CAP, tenantId: "tenant-a", idempotencyKey: "plain-fail", params: { memberId: "1" }, maxAttempts: 1 });
    const a1 = (await dequeue(pool, { workerId: "w1", leaseSeconds: LEASE }))!;
    await completeJob(pool, { jobId: a1.id, fencingToken: a1.fencing_token, workerId: "w1", outcome: terminal("failed"), reconcileDueSeconds: DUE });
    const j = await row(a1.id);
    expect(j).toMatchObject({ state: "failed", reconcile_after: null });
    expect(jobSettled(j)).toBe(true);
  });

  it("D55: T6.2 (the worker of attempt 2 died before its intent, at the crash cap: crash_limit, D57) after a resubmit: failed AND marked", async () => {
    // A crash cap of 1, so attempt 2's death is the cap (D57: under the default cap of 5 it is a T6.1 requeue).
    const { job } = await enqueue(pool, { capability: CAP, tenantId: "tenant-a", idempotencyKey: "t62", params: { memberId: "1" }, maxAttempts: 2, maxCrashes: 1 });
    const a1 = (await dequeue(pool, { workerId: "w1", leaseSeconds: LEASE }))!;
    await writeCommitIntent(pool, { jobId: a1.id, fencingToken: a1.fencing_token, workerId: "w1", leaseSeconds: LEASE });
    const moved = await completeIntoVerify(pool, {
      jobId: a1.id,
      fencingToken: a1.fencing_token,
      workerId: "w1",
      leaseSeconds: LEASE,
      outcome: jobOutcomeFor({ kind: "result", result: cuFailure }, { attempt: 1, maxAttempts: 2, irreversibleStarted: true }),
    });
    if (!moved.recorded) throw new Error(moved.detail);
    await writeVerifyResult(pool, { jobId: job.id, fencingToken: moved.fencingToken, workerId: "w1", lookups: [0, 0], evidenceRefs: ["e", "e"], decision: { decision: "resubmitted", to: "queued", outcome: null, error: "r" }, result: null, reconcileDueSeconds: DUE });
    await dequeue(pool, { workerId: "dead", leaseSeconds: LEASE }); // attempt 2/2, then the worker dies
    await pool.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [job.id]);
    const { recovered } = await recoverExpired(pool, { workerId: "rescuer", leaseSeconds: LEASE, reconcileDueSeconds: DUE });
    expect(recovered.map((r) => r.action.label)).toEqual(["T6.2"]);
    expect(await row(job.id)).toMatchObject({ state: "failed", outcome: "crash_limit", crashes: 1, reconciled_at: null });
    expect(await dueIn(job.id)).toBeGreaterThan(DUE - 2);
  });

  it("D55: T7 exhausted / not_committed_final are [0, 0] reads themselves: marked with no resubmit before; T7 escalated (needs_human) is a human's: not marked", async () => {
    const exhausted = await verifiedOnce({ decision: "exhausted", to: "failed", outcome: "not_committed_attempts_exhausted", error: "x" });
    expect(exhausted).toMatchObject({ state: "failed", reconciled_at: null });
    expect(await dueIn(exhausted.id)).toBeGreaterThan(DUE - 2);
    const final = await verifiedOnce({ decision: "not_committed_final", to: "business_outcome", outcome: "business_outcome", error: "x" }, 3);
    expect(final).toMatchObject({ state: "business_outcome" });
    expect(await dueIn(final.id)).toBeGreaterThan(DUE - 2);
    const escalated = await verifiedOnce({ decision: "escalated", to: "needs_human", outcome: "ambiguous", error: "x" }, 3);
    expect(escalated).toMatchObject({ state: "needs_human", reconcile_after: null });
  });

  it("T7 already_done after an earlier resubmit (attempt 2 crashed after Submit, verified [1]): marked", async () => {
    const a2 = await resubmittedAndLeased();
    await writeCommitIntent(pool, { jobId: a2.id, fencingToken: a2.fencing_token, workerId: "w2", leaseSeconds: LEASE });
    const outcome = jobOutcomeFor({ kind: "result", result: cuFailure }, { attempt: 2, maxAttempts: 3, irreversibleStarted: true });
    const moved = await completeIntoVerify(pool, { jobId: a2.id, fencingToken: a2.fencing_token, workerId: "w2", leaseSeconds: LEASE, outcome });
    if (!moved.recorded) throw new Error(moved.detail);
    const done = { decision: "already_done" as const, to: "succeeded" as const, outcome: "already_done" as const, confirmationRef: "TXN-7", evidenceRef: "e", error: null };
    await writeVerifyResult(pool, { jobId: a2.id, fencingToken: moved.fencingToken, workerId: "w2", lookups: [1], evidenceRefs: ["e"], decision: done, result: success("TXN-7"), reconcileDueSeconds: DUE });
    expect(await row(a2.id)).toMatchObject({ state: "succeeded", outcome: "already_done", reconciled_at: null });
    expect(await dueIn(a2.id)).toBeGreaterThan(DUE - 2);
  });
});

describe("R1 (the claim) and R2 (the result)", () => {
  it("R1 takes nothing before the job is due; once due it takes it: still succeeded, token + 1, the reconcile lease, a 'reconcile' phase", async () => {
    const j = await succeededAfterResubmit();
    expect(await claimReconcile(pool, { workerId: "r1", leaseSeconds: LEASE })).toBeNull();
    await makeDue(j.id);
    const claim = (await claimReconcile(pool, { workerId: "r1", leaseSeconds: LEASE }))!;
    expect(claim).toMatchObject({ label: "R1", fencingToken: j.fencing_token + 1, confirmationRef: "TXN-000002", job: { id: j.id } });
    expect(await row(j.id)).toMatchObject({ state: "succeeded", fencing_token: j.fencing_token + 1, lease_owner: "r1" });
    expect((await phases(j.id)).at(-1)).toMatchObject({ reason: "reconcile", worker_id: "r1", decision: null });
    expect(await claimReconcile(pool, { workerId: "r2", leaseSeconds: LEASE })).toBeNull(); // held
  });

  it("two concurrent claims never take the same job (SKIP LOCKED); 4 due jobs, 8 claimers: each claimed once", async () => {
    const jobs = [];
    for (let i = 0; i < 4; i += 1) jobs.push(await succeededAfterResubmit(`TXN-${i}`));
    for (const j of jobs) await makeDue(j.id);
    const claims = (await Promise.all(Array.from({ length: 8 }, (_, i) => claimReconcile(pool, { workerId: `r${i}`, leaseSeconds: LEASE })))).filter((c): c is ReconcileClaim => c !== null);
    expect(claims.map((c) => c.job.id).sort()).toEqual(jobs.map((j) => j.id).sort());
  });

  it("a dead reconciler: once its lease expires the job is claimable again; its open phase is closed 'crashed'; its late R2 is fenced (lease_lost)", async () => {
    const j = await succeededAfterResubmit();
    await makeDue(j.id);
    const dead = (await claimReconcile(pool, { workerId: "dead", leaseSeconds: LEASE }))!;
    await pool.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [j.id]);
    const alive = (await claimReconcile(pool, { workerId: "alive", leaseSeconds: LEASE }))!;
    expect(alive.fencingToken).toBe(dead.fencingToken + 1);
    expect((await phases(j.id)).slice(-2).map((p) => [p.worker_id, p.decision])).toEqual([
      ["dead", "crashed"],
      ["alive", null],
    ]);
    expect(recovererOf((await phases(j.id)).at(-2)!.error), "the orphan rule reads the recoverer from this text (D92)").toBe("alive");
    const decision = { decision: "reconciled" as const, to: "succeeded" as const, outcome: null, matches: 1 as const, firstMatchRef: "TXN-000002", error: null };
    const late = await writeReconcileResult(pool, { jobId: j.id, fencingToken: dead.fencingToken, workerId: "dead", decision, lookups: [1], evidenceRefs: ["e"], patch: {} });
    expect(late).toMatchObject({ recorded: false, reason: "lease_lost" });
    expect(await row(j.id)).toMatchObject({ lease_owner: "alive", reconciled_at: null, reconcile_crashes: 1 }); // untouched; the death counted (D59)
  });
});

describe("a reconciler's deaths (D59): counted apart from the job's crash budget; at max_crashes the workers' pass abandons the reconcile (R3); rote reconcile --since still covers it", () => {
  /** A reconcile claim whose reconciler then dies: its lease is made to expire with its phase still open. */
  async function claimAndDie(workerId: string): Promise<ReconcileClaim> {
    const claim = await claimReconcile(pool, { workerId, leaseSeconds: LEASE });
    if (!claim) throw new Error(`${workerId}: nothing claimed`);
    await pool.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [claim.job.id]);
    return claim;
  }
  function recordingLog() {
    const lines: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];
    const at = (level: string) => (obj: Record<string, unknown>, msg: string) => void lines.push({ level, obj, msg });
    return { log: { info: at("info"), warn: at("warn"), error: at("error") }, lines };
  }

  it("5 reconcilers die: counted in reconcile_crashes, never in crashes; the pass's 6th claim abandons it (state kept, token + 1, lease released, settled, reconcile_abandoned_total + an error line), never claims it again; the last dead one's R2 is fenced; the batch still reconciles it", async () => {
    const j = await succeededAfterResubmit();
    const crashesBefore = j.crashes;
    await makeDue(j.id);
    let last: ReconcileClaim | null = null;
    for (let i = 1; i <= 5; i += 1) {
      last = await claimAndDie(`dead-${i}`);
      expect(await row(j.id), `after claim ${i}`).toMatchObject({ reconcile_crashes: i - 1, reconcile_abandoned_at: null, crashes: crashesBefore });
    }
    // The 6th claim closes the 5th death: 5 of max_crashes 5 -> R3, and nothing else is due.
    const metrics = new InMemoryCounters();
    const { log, lines } = recordingLog();
    const abandoned: string[] = [];
    expect(await claimReconcile(pool, { workerId: "alive", leaseSeconds: LEASE, log, metrics, onAbandoned: (a) => abandoned.push(a.job.id) })).toBeNull();
    expect(abandoned).toEqual([j.id]);
    const after = await row(j.id);
    expect(after).toMatchObject({
      state: "succeeded", // kept, with its outcome and result
      outcome: "success",
      reconcile_crashes: 5,
      crashes: crashesBefore, // the job's own crash budget never sees a reconciler's death
      fencing_token: last!.fencingToken + 1,
      lease_owner: null,
      lease_expires_at: null,
      reconciled_at: null,
    });
    expect(after.reconcile_abandoned_at).toBeInstanceOf(Date);
    expect((after.result as { outputs: { confirmationRef: string } }).outputs.confirmationRef).toBe("TXN-000002");
    expect(jobSettled(after)).toBe(true);
    expect(reconcileStatus(after)).toBe("abandoned");
    expect(metrics.get("reconcile_abandoned_total")).toBe(1);
    expect(lines).toEqual([
      expect.objectContaining({
        level: "error",
        msg: "reconcile: ABANDONED after 5 dead reconcilers: the job stays succeeded; only `rote reconcile --since` re-reads it now",
        obj: expect.objectContaining({ jobId: j.id, label: "R3", reconcileCrashes: 5, maxCrashes: 5, reconcile_abandoned_total: 1 }),
      }),
    ]);
    const reconcilePhases = (await phases(j.id)).filter((p) => p.reason === "reconcile");
    expect(reconcilePhases.map((p) => [p.worker_id, p.decision])).toEqual([1, 2, 3, 4, 5].map((i) => [`dead-${i}`, "crashed"]));
    expect(reconcilePhases.at(-1)!.error).toMatch(/the pass abandoned the job's reconcile \(R3, alive\)/);
    expect(recovererOf(reconcilePhases.at(-1)!.error), "the orphan rule reads the recoverer from this text (D92)").toBe("alive");
    // The pass never claims it again, however long it waits.
    await makeDue(j.id);
    expect(await claimReconcile(pool, { workerId: "alive", leaseSeconds: LEASE })).toBeNull();
    // The 5th reconciler, only paused, wakes and writes R2: fenced out as lease_lost (the token moved), not illegal.
    const decision = { decision: "reconciled" as const, to: "succeeded" as const, outcome: null, matches: 1 as const, firstMatchRef: "TXN-000002", error: null };
    expect(await writeReconcileResult(pool, { jobId: j.id, fencingToken: last!.fencingToken, workerId: "dead-5", decision, lookups: [1], evidenceRefs: ["e"], patch: {} })).toMatchObject({
      recorded: false,
      reason: "lease_lost",
    });
    // The end-of-day batch still re-reads it, and decides: reconciled. The abandonment stays as the record.
    const report = await reconcileWindow(ctx([count(1, "TXN-000002")]), { sinceSeconds: 3600 });
    expect(report.rows).toEqual([expect.objectContaining({ jobId: j.id, result: "reconciled", matches: 1, wasAbandonedAt: after.reconcile_abandoned_at })]);
    const batched = await row(j.id);
    expect(batched).toMatchObject({ state: "succeeded", reconcile_crashes: 5, crashes: crashesBefore });
    expect(batched.reconciled_at).toBeInstanceOf(Date);
    expect(batched.reconcile_abandoned_at).toEqual(after.reconcile_abandoned_at);
    expect(reconcileStatus(batched)).toBe("reconciled");
  });

  it("the cap is the job's max_crashes; the pass moves on to the next due job in the same claim; the batch counts a death it finds and never abandons", async () => {
    // Job A: max_crashes 1 -- its first dead reconciler is the cap. Job B: due after A.
    const a = await endedAfterResubmit("failed");
    await pool.query("UPDATE jobs SET max_crashes = 1, reconcile_after = now() - interval '2 seconds' WHERE id = $1", [a.id]);
    const b = await succeededAfterResubmit("TXN-000009");
    await makeDue(b.id);
    await claimAndDie("dead-a"); // takes A (due first)
    const claim = (await claimReconcile(pool, { workerId: "next", leaseSeconds: LEASE }))!;
    expect(claim.job.id).toBe(b.id); // A abandoned on the way, B claimed
    expect(await row(a.id)).toMatchObject({ state: "failed", reconcile_crashes: 1, crashes: a.crashes, lease_owner: null });
    expect(reconcileStatus(await row(a.id))).toBe("abandoned");
    // The batch's claim of B, after B's reconciler dies too: counted (1), and B is leased, never abandoned,
    // although B's max_crashes is lowered to 1 here.
    await pool.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second', max_crashes = 1 WHERE id = $1", [b.id]);
    const byBatch = (await claimReconcileJob(pool, { jobId: b.id, workerId: "batch", leaseSeconds: LEASE }))!;
    expect(byBatch).toMatchObject({ label: "R1", job: { id: b.id } });
    expect(await row(b.id)).toMatchObject({ reconcile_crashes: 1, reconcile_abandoned_at: null, lease_owner: "batch" });
    // A is still claimable by id (the batch covers it).
    expect(await claimReconcileJob(pool, { jobId: a.id, workerId: "batch", leaseSeconds: LEASE })).toMatchObject({ label: "R1", state: "failed" });
  });
});

describe("R1 (the claim) and R2 (the result): R2 per decision", () => {

  it("1 match -> reconciled: stays succeeded, reconciled_at set, lease released, settled; the phase says so", async () => {
    const j = await succeededAfterResubmit();
    await makeDue(j.id);
    const c = ctx([count(1, "TXN-000002")]);
    const done = await runReconcilePhase(c, (await claimReconcile(pool, { workerId: "reconciler", leaseSeconds: LEASE }))!);
    expect(done).toMatchObject({ recorded: true, decision: { decision: "reconciled" } });
    const after = await row(j.id);
    expect(after).toMatchObject({ state: "succeeded", outcome: "success", lease_owner: null, lease_expires_at: null });
    expect(after.reconciled_at).toBeInstanceOf(Date);
    expect(jobSettled(after)).toBe(true);
    expect((await phases(j.id)).at(-1)).toMatchObject({ reason: "reconcile", decision: "reconciled", lookups: [1] });
    expect(c.metrics.get("reconcile_decisions_total", { decision: "reconciled" })).toBe(1);
  });

  it("2 matches -> duplicate_suspected: needs_human, the job's own result kept + result.reconcile, duplicates_detected_total = 1, an error-level log line", async () => {
    const j = await succeededAfterResubmit("TXN-000002");
    await makeDue(j.id);
    const errors: Array<Record<string, unknown>> = [];
    const c = ctx([count(2, "TXN-000001")], { log: { info() {}, warn() {}, error: (o) => errors.push(o) } });
    await runReconcilePhase(c, (await claimReconcile(pool, { workerId: "reconciler", leaseSeconds: LEASE }))!);
    const after = await row(j.id);
    expect(after).toMatchObject({ state: "needs_human", outcome: "duplicate_suspected", lease_owner: null });
    expect(after.error).toMatch(/reconcile found 2 transfers with this memo_key/);
    expect(after.result).toMatchObject({
      status: "success",
      outputs: { confirmationRef: "TXN-000002" },
      reconcile: { decision: "duplicate_suspected", matches: 2, firstMatchRef: "TXN-000001", jobConfirmationRef: "TXN-000002", lookups: [2], evidenceRefs: ["evidence://fake-2"] },
    });
    expect(jobSettled(after)).toBe(true);
    expect(c.metrics.get("duplicates_detected_total")).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ decision: "duplicate_suspected", matches: 2, duplicates_detected_total: 1 });
  });

  it("0 matches, or a page it cannot read -> reconcile_unreadable: needs_human", async () => {
    for (const reading of [count(0), garbled]) {
      const j = await succeededAfterResubmit();
      await makeDue(j.id);
      await runReconcilePhase(ctx([reading]), (await claimReconcile(pool, { workerId: "reconciler", leaseSeconds: LEASE }))!);
      expect(await row(j.id)).toMatchObject({ state: "needs_human", outcome: "reconcile_unreadable" });
    }
  });

  it("the bank unavailable (after the one retry) -> reconcile_deferred: stays succeeded, reconcile_after moved by the backoff, not settled; then due again and reconciled", async () => {
    const j = await succeededAfterResubmit();
    await makeDue(j.id);
    const c = ctx([unavailable]);
    const done = await runReconcilePhase(c, (await claimReconcile(pool, { workerId: "reconciler", leaseSeconds: LEASE }))!);
    expect(done.decision).toMatchObject({ decision: "reconcile_deferred", backoffSeconds: 5 });
    expect(c.calls).toEqual([1]); // BANK_UNAVAILABLE is unavailable at once (no retry: it is not transient)
    const after = await row(j.id);
    expect(after).toMatchObject({ state: "succeeded", reconciled_at: null, lease_owner: null });
    expect(await dueIn(j.id)).toBeGreaterThan(3);
    expect(jobSettled(after)).toBe(false);
    await makeDue(j.id);
    await runReconcilePhase(ctx([count(1)]), (await claimReconcile(pool, { workerId: "reconciler", leaseSeconds: LEASE }))!);
    expect((await phases(j.id)).filter((p) => p.reason === "reconcile").map((p) => p.decision)).toEqual(["reconcile_deferred", "reconciled"]);
    expect(jobSettled(await row(j.id))).toBe(true);
  });
});

describe("D55: the reconcile pass on a job that ended FAILED or BUSINESS_OUTCOME after a [0, 0] verify (expects 0 rows)", () => {
  it("R1 claims a due failed job: it STAYS failed, token + 1, the reconcile lease, a 'reconcile' phase; the claim says which state it promised", async () => {
    const j = await endedAfterResubmit("failed");
    expect(await claimReconcile(pool, { workerId: "r1", leaseSeconds: LEASE })).toBeNull(); // not due yet
    await makeDue(j.id);
    const claim = (await claimReconcile(pool, { workerId: "r1", leaseSeconds: LEASE }))!;
    expect(claim).toMatchObject({ label: "R1", state: "failed", fencingToken: j.fencing_token + 1, job: { id: j.id } });
    expect(await row(j.id)).toMatchObject({ state: "failed", lease_owner: "r1" });
    expect((await phases(j.id)).at(-1)).toMatchObject({ reason: "reconcile", decision: null });
  });

  it("0 matches -> reconciled: stays failed / business_outcome, reconciled_at set, lease released, settled", async () => {
    for (const state of ["failed", "business_outcome"] as const) {
      const j = await endedAfterResubmit(state);
      await makeDue(j.id);
      const c = ctx([count(0)]);
      const done = await runReconcilePhase(c, (await claimReconcile(pool, { workerId: "reconciler", leaseSeconds: LEASE }))!);
      expect(done, state).toMatchObject({ recorded: true, decision: { decision: "reconciled", to: state, matches: 0 } });
      const after = await row(j.id);
      expect(after).toMatchObject({ state, lease_owner: null });
      expect(after.reconciled_at).toBeInstanceOf(Date);
      expect(jobSettled(after)).toBe(true);
      expect(c.metrics.get("reconcile_decisions_total", { decision: "reconciled" })).toBe(1);
    }
  });

  it("the reviewer's case: a resubmitted job that ended failed, then a zombie row (1 match) -> unrecorded_commit_suspected: needs_human, its result kept + result.reconcile, unrecorded_commits_detected_total = 1, an error-level log line", async () => {
    const j = await endedAfterResubmit("failed");
    await makeDue(j.id);
    const errors: Array<Record<string, unknown>> = [];
    const c = ctx([count(1, "TXN-000009")], { log: { info() {}, warn() {}, error: (o) => errors.push(o) } });
    await runReconcilePhase(c, (await claimReconcile(pool, { workerId: "reconciler", leaseSeconds: LEASE }))!);
    const after = await row(j.id);
    expect(after).toMatchObject({ state: "needs_human", outcome: "unrecorded_commit_suspected", lease_owner: null });
    expect(after.error).toMatch(/reconcile found 1 transfer\(s\) with this memo_key although the job ended failed/);
    expect(after.result).toMatchObject({ reconcile: { decision: "unrecorded_commit_suspected", matches: 1, firstMatchRef: "TXN-000009", lookups: [1], evidenceRefs: ["evidence://fake-1"] } });
    expect(jobSettled(after)).toBe(true);
    expect(c.metrics.get("unrecorded_commits_detected_total")).toBe(1);
    expect(c.metrics.get("duplicates_detected_total")).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ decision: "unrecorded_commit_suspected", jobState: "failed", matches: 1, unrecorded_commits_detected_total: 1 });
    expect((await phases(j.id)).at(-1)).toMatchObject({ reason: "reconcile", decision: "unrecorded_commit_suspected", lookups: [1] });
  });

  it("R2's guard: a decision that would move a failed job to ANOTHER terminal state (failed -> succeeded) is refused as illegal_transition; the job is untouched", async () => {
    const j = await endedAfterResubmit("failed");
    await makeDue(j.id);
    const claim = (await claimReconcile(pool, { workerId: "r", leaseSeconds: LEASE }))!;
    const wrong = { decision: "reconciled" as const, to: "succeeded" as const, outcome: null, matches: 1 as const, firstMatchRef: "TXN-1", error: null };
    const res = await writeReconcileResult(pool, { jobId: j.id, fencingToken: claim.fencingToken, workerId: "r", decision: wrong, lookups: [1], evidenceRefs: ["e"], patch: {} });
    expect(res).toMatchObject({ recorded: false, reason: "illegal_transition" });
    expect(await row(j.id)).toMatchObject({ state: "failed", lease_owner: "r", reconciled_at: null });
  });

  it("rote reconcile --since covers them too: a failed job the workers' pass reconciled with 0, a late row appears, the batch flags it unrecorded_commit_suspected", async () => {
    const j = await endedAfterResubmit("failed");
    await makeDue(j.id);
    await runReconcilePhase(ctx([count(0)]), (await claimReconcile(pool, { workerId: "reconciler", leaseSeconds: LEASE }))!);
    expect(await row(j.id)).toMatchObject({ state: "failed" });
    const report = await reconcileWindow(ctx([count(1)], { workerId: "reconcile:batch" }), { sinceSeconds: 3600 });
    expect(report.rows).toMatchObject([{ jobId: j.id, state: "failed", result: "unrecorded_commit_suspected", matches: 1 }]);
    expect(report).toMatchObject({ flagged: 1, undecided: 0 });
    expect(await row(j.id)).toMatchObject({ state: "needs_human", outcome: "unrecorded_commit_suspected" });
  });
});

describe("rote reconcile --since (the end-of-day batch, D51)", () => {
  it("re-reads every job in the window that succeeded after a resubmit, REGARDLESS of reconciled_at; flags 2+ like R2; leaves not-yet-due jobs to the workers' pass; ignores jobs never resubmitted", async () => {
    const reconciled = await succeededAfterResubmit("TXN-A");
    await makeDue(reconciled.id);
    await runReconcilePhase(ctx([count(1, "TXN-A")]), (await claimReconcile(pool, { workerId: "reconciler", leaseSeconds: LEASE }))!);
    expect((await row(reconciled.id)).reconciled_at).toBeInstanceOf(Date); // the workers' pass ran: 1 match then
    const notDue = await succeededAfterResubmit("TXN-B"); // reconcile_after ~60 s out
    const { job: plain } = await enqueue(pool, { capability: CAP, tenantId: "tenant-a", idempotencyKey: "plain", params: { memberId: "1" } });
    const p1 = (await dequeue(pool, { workerId: "w", leaseSeconds: LEASE }))!;
    await completeJob(pool, { jobId: p1.id, fencingToken: p1.fencing_token, workerId: "w", outcome: jobOutcomeFor({ kind: "result", result: success("TXN-C") }, { attempt: 1, maxAttempts: 3, irreversibleStarted: true }) });
    // A zombie clicked after the pass: the history now shows 2.
    const report = await reconcileWindow(ctx([count(2, "TXN-A")], { workerId: "reconcile:batch" }), { sinceSeconds: 3600 });
    expect(report.rows.map((r) => [r.jobId, r.result])).toEqual([
      [reconciled.id, "duplicate_suspected"],
      [notDue.id, "not_due"],
    ]);
    expect(report).toMatchObject({ flagged: 1, undecided: 0 });
    expect(await row(reconciled.id)).toMatchObject({ state: "needs_human", outcome: "duplicate_suspected" });
    expect(await row(notDue.id)).toMatchObject({ state: "succeeded", reconciled_at: null });
    expect(await row(plain.id)).toMatchObject({ state: "succeeded", reconcile_after: null });
  });

  it("the window: a job whose reconcile_after is older than --since is not read", async () => {
    const j = await succeededAfterResubmit();
    await pool.query("UPDATE jobs SET reconcile_after = now() - interval '2 hours', reconciled_at = now() - interval '2 hours' WHERE id = $1", [j.id]);
    const report = await reconcileWindow(ctx([]), { sinceSeconds: 3600 });
    expect(report.rows).toEqual([]);
  });

  it("a job held by a live reconciler is reported busy, not read", async () => {
    const j = await succeededAfterResubmit();
    await makeDue(j.id);
    await claimReconcile(pool, { workerId: "worker", leaseSeconds: LEASE });
    const report = await reconcileWindow(ctx([]), { sinceSeconds: 3600 });
    expect(report.rows).toMatchObject([{ jobId: j.id, result: "busy" }]);
    expect(report.undecided).toBe(1);
    expect(await claimReconcileJob(pool, { jobId: j.id, workerId: "x", leaseSeconds: LEASE })).toBeNull();
  });

  it("parseDurationSeconds: 90s, 30m, 24h, 2d, a bare number; refuses junk and zero", () => {
    expect(["90s", "30m", "24h", "2d", "45"].map(parseDurationSeconds)).toEqual([90, 1800, 86_400, 172_800, 45]);
    for (const bad of ["", "1w", "-5m", "0", "abc"]) expect(() => parseDurationSeconds(bad), bad).toThrow(RangeError);
  });
});
