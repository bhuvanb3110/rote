// The job's spans across attempts and workers (docs/history/plans/step-13b.md sections 2-4, D68, D69), against real Postgres,
// with NO browser: workers with a scripted runJob and a scripted lookup (the invokeLookup seam), each with its own
// in-memory exporter, so the mutation check's CI job (Postgres, no Chromium) can run it. The real-browser version,
// rooted at the API, is the trace test (trace.db.test.ts).
//
// What is pinned:
//   - one attempt's spans and their parents: job.dequeue, browser.acquire, commit.intent and job.complete under
//     job.attempt (its deterministic id, attemptSpanId(trace, token)), job.attempt under the job's root;
//   - MUTANT 15's guard: the commit-intent hook returns at once, and the job path never calls flush;
//   - a worker dead right after its intent, recovered by a second one (T6.4): job.attempt.recovered under the DEAD
//     attempt's id, synthesized, with the database's times, so the dead worker's spans keep their parent;
//   - a dead verifier (T6.5): its commit.verify synthesized under the phase's id;
//   - a lease-lost zombie: its job.attempt under a FRESH id with lease.lost, never a duplicate of the recovered one;
//   - a dead reconciler: its job.reconcile synthesized by the next claim; the new reconcile's span and lookup;
//   - D68's limit (13c, reviewer decision 2 on 13b as corrected): killed right after its own T4, the worker's
//     exported children are orphans, and the orphan rule (src/telemetry/orphans.ts) explains every one by the attempt
//     it closed itself; after a death before the closing write, recovery leaves none;
//   - every span: allowlisted keys only; no credential, param, raw client key or URL anywhere.
import { setTimeout as delay } from "node:timers/promises";
import type { Browser } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Capability, ReplayResult } from "../artifact/index.js";
import { jobOutcomeFor, type LookupEnd } from "../fleet/stateMachine.js";
import { dequeue, enqueue, JobRowSchema, type JobRow, type Pool } from "../queue/index.js";
import { createTestSchema, resetQueueTables, type TestSchema } from "../queue/testDb.js";
import {
  attemptSpanId,
  explainOrphans,
  findOrphans,
  holderRowsFrom,
  idempotencyKeyDigest,
  NO_TELEMETRY,
  OtelTelemetry,
  phaseSpanId,
  SPAN_ATTRIBUTES,
  SPAN_EVENTS,
  type SpanRecord,
  type Telemetry,
} from "../telemetry/index.js";
import { createRedactor, loadTenantCredentials } from "./credentials.js";
import type { FaultInjector } from "./fault.js";
import { writeCommitIntent } from "./intent.js";
import { Worker } from "./loop.js";
import { claimReconcile, runReconcilePhase } from "./reconcile.js";
import { createRecoverySweep, type VerifyClaim } from "./recover.js";
import type { RunJobOptions, RunJobResult } from "./runJob.js";
import { runVerifyPhase, type VerifyContext } from "./verify.js";
import { completeIntoVerify } from "./verifySql.js";

const CAP = {
  id: "transfer",
  inputs: [
    { name: "memberId", type: "string", required: true, redact: false, description: "m" },
    { name: "toMemberId", type: "string", required: true, redact: false, description: "t" },
    { name: "amount", type: "string", required: true, redact: false, description: "a" },
  ],
  steps: [],
} as unknown as Pick<Capability, "id" | "inputs" | "steps">;
const PARAMS = { memberId: "10001", toMemberId: "10002", amount: "12.34" };
/** The client's Idempotency-Key: only its sha256 prefix may reach a span (reviewer decision 3). */
const RAW_KEY = "client-Idem-Key-8f2c-SECRET";
const CREDS = { ROTE_CRED_TENANT_A_USERNAME: "fake-user-a-spans", ROTE_CRED_TENANT_A_PASSWORD: "fake-pass-a-spans" };
const SUCCESS: ReplayResult = { status: "success", outputs: { confirmationRef: "TXN-000001" }, evidenceRef: "evidence://fake" };
const CU_FAILURE: ReplayResult = { status: "failure", atStepId: "step-12", expected: "x", observed: "503", category: "unexpected-state", evidenceRef: "e", commitUncertain: { irreversibleStepId: "step-11", detail: "t" } };
const COUNT_1: LookupEnd = { kind: "result", result: { status: "success", outputs: { matchingCount: "1", firstMatchRef: "TXN-000001" }, evidenceRef: "evidence://fake-1" } };

let db: TestSchema;
let pool: Pool;
const telemetries: OtelTelemetry[] = [];

beforeAll(async () => {
  db = await createTestSchema("worker_spans");
  pool = db.pool;
});
afterAll(async () => {
  for (const t of telemetries) await t.shutdown(500);
  await db?.drop();
});
beforeEach(async () => {
  await resetQueueTables(pool);
});

function memory(instanceId: string): OtelTelemetry {
  const t = new OtelTelemetry({ serviceName: "rote-worker", instanceId, traces: { kind: "memory" }, metrics: false, batch: { scheduledDelayMillis: 50 } });
  telemetries.push(t);
  return t;
}

async function spansOf(...ts: OtelTelemetry[]): Promise<SpanRecord[]> {
  const out: SpanRecord[] = [];
  for (const t of ts) {
    await t.flush(2000);
    out.push(...t.finishedSpans());
  }
  return out;
}

const byName = (spans: SpanRecord[], name: string) => spans.filter((s) => s.name === name);
const one = (spans: SpanRecord[], name: string) => {
  const found = byName(spans, name);
  expect(found, `exactly one ${name} (got ${found.length})`).toHaveLength(1);
  return found[0]!;
};

/** Every span: allowlisted keys, known events, and none of the job's params, credentials, raw key or a URL. */
function expectRedacted(spans: SpanRecord[]): void {
  expect(spans.length).toBeGreaterThan(0);
  for (const s of spans) {
    const allowed: readonly string[] = SPAN_ATTRIBUTES[s.name as keyof typeof SPAN_ATTRIBUTES];
    expect(allowed, `${s.name} has an allowlist`).toBeDefined();
    for (const key of Object.keys(s.attributes)) expect(allowed, `${s.name}.${key}`).toContain(key);
    for (const e of s.events) expect(SPAN_EVENTS as readonly string[]).toContain(e);
    const text = JSON.stringify({ attributes: s.attributes, events: s.events });
    for (const v of [RAW_KEY, ...Object.values(CREDS), "http://", "12.34"]) expect(text, `${s.name} carries ${v}`).not.toContain(v);
    // Member ids by equality: a random job id could contain "10001" by chance.
    for (const v of Object.values(s.attributes)) expect([PARAMS.memberId, PARAMS.toMemberId], `${s.name}`).not.toContain(v);
  }
}

/**
 * A process that can die mid-call (the after-complete case): once die() runs, no telemetry call reaches `inner`, and a
 * span started before it but not yet ended is never ended (a SIGKILL ends nothing). Methods are listed by hand:
 * OtelTelemetry is a class, so a spread would drop them.
 */
function dying(inner: OtelTelemetry): { telemetry: Telemetry; die(): void } {
  let dead = false;
  const telemetry: Telemetry = {
    enabled: inner.enabled,
    count: (n, l, b) => void (dead || inner.count(n, l, b)),
    observe: (n, v) => void (dead || inner.observe(n, v)),
    adjust: (n, d) => void (dead || inner.adjust(n, d)),
    startSpan: (name, options) => {
      if (dead) return NO_TELEMETRY.startSpan(name, options);
      const span = inner.startSpan(name, options);
      return {
        setAttributes: (a) => void (dead || span.setAttributes(a)),
        addEvent: (e) => void (dead || span.addEvent(e)),
        end: (at) => void (dead || span.end(at)),
      };
    },
    metricsHandler: () => inner.metricsHandler(),
    registerGauges: (r, c) => inner.registerGauges(r, c),
    flush: (c) => inner.flush(c),
    shutdown: (c) => inner.shutdown(c),
  };
  return { telemetry, die: () => void (dead = true) };
}

/** One trace: every span in the job's trace, no duplicate id, every parent present (or the job's root). */
function expectOneTrace(spans: SpanRecord[], job: JobRow): void {
  for (const s of spans) expect(s.traceId, s.name).toBe(job.trace_id);
  const ids = spans.map((s) => s.spanId);
  expect(new Set(ids).size, "no span id twice").toBe(ids.length);
  const known = new Set([...ids, job.root_span_id!]);
  for (const s of spans) expect(known.has(s.parentSpanId!), `${s.name}'s parent ${s.parentSpanId} is in the trace`).toBe(true);
}

async function newJob(maxAttempts = 3): Promise<JobRow> {
  return (await enqueue(pool, { capability: CAP, tenantId: "tenant-a", idempotencyKey: `${RAW_KEY}-${Math.random()}`, params: PARAMS, maxAttempts })).job;
}

const row = async (id: string) => JobRowSchema.parse((await pool.query("SELECT * FROM jobs WHERE id = $1", [id])).rows[0]);

function worker(workerId: string, telemetry: Telemetry, runJob: (job: JobRow, options: RunJobOptions) => Promise<RunJobResult>, over: Partial<ConstructorParameters<typeof Worker>[0]> = {}): Worker {
  return new Worker({ pool, workerId, leaseSeconds: 30, getBrowser: async () => ({}) as Browser, redact: (s) => s, runJob, telemetry, ...over });
}

function verifyCtx(workerId: string, telemetry: Telemetry, script: LookupEnd[]): VerifyContext {
  const credentials = loadTenantCredentials(CREDS, ["tenant-a"], ["username", "password"]);
  return {
    pool,
    workerId,
    leaseSeconds: 30,
    settleMs: 0,
    getBrowser: async () => {
      throw new Error("the scripted lookup never needs a browser");
    },
    credentials,
    redact: createRedactor(credentials),
    evidenceBaseDir: "unused",
    invokeLookup: async ({ attempt }) => script[Math.min(attempt, script.length) - 1]!,
    telemetry,
  };
}

/** A second worker that only recovers and verifies (T6.x, then the verify phase): its beforeDequeue + verify. */
function recoverer(workerId: string, telemetry: OtelTelemetry, script: LookupEnd[] = [COUNT_1]): Worker {
  const vctx = verifyCtx(workerId, telemetry, script);
  return worker(workerId, telemetry, async () => {
    throw new Error("this worker only recovers");
  }, {
    beforeDequeue: createRecoverySweep({ pool, workerId, leaseSeconds: 30, telemetry, reconcile: true }),
    verify: (claim: VerifyClaim, controller, hard) => runVerifyPhase(vctx, claim, controller, hard),
    reconcile: (claim, controller, hard) => runReconcilePhase(vctx, claim, controller, hard),
  });
}

describe("one attempt's spans (Step 13b)", () => {
  it("dequeue, browser, intent and complete hang under job.attempt (its deterministic id), which hangs under the job's root", async () => {
    const job = await newJob();
    const t = memory("w-1");
    const w = worker("w-1", t, async (_job, options) => {
      await options.commitIntent!();
      return { end: { kind: "result", result: SUCCESS }, irreversibleStarted: true };
    });
    expect(await w.tick()).toBe("ran");
    expect(await row(job.id)).toMatchObject({ state: "succeeded", outcome: "success" });
    const spans = await spansOf(t);
    expect(spans.map((s) => s.name).sort()).toEqual(["browser.acquire", "commit.intent", "job.attempt", "job.complete", "job.dequeue"]);
    expectOneTrace(spans, job);
    expectRedacted(spans);
    const attempt = one(spans, "job.attempt");
    expect(attempt).toMatchObject({ spanId: attemptSpanId(job.trace_id, 1), parentSpanId: job.root_span_id, instanceId: "w-1" });
    expect(attempt.attributes).toEqual({ attempt: 1, worker_id: "w-1", fencing_token: 1, outcome: "success" });
    for (const name of ["job.dequeue", "browser.acquire", "commit.intent", "job.complete"]) expect(one(spans, name).parentSpanId, name).toBe(attempt.spanId);
    expect(one(spans, "job.dequeue").attributes).toMatchObject({ job_id: job.id, tenant: "tenant-a", capability_id: "transfer", attempt: 1, queue_wait_ms: expect.any(Number) });
    expect(one(spans, "browser.acquire").attributes).toMatchObject({ pool_size: 1, wait_ms: expect.any(Number) });
    // Reviewer decision 3: the client's key as its sha256 prefix only, the memo_key raw.
    expect(one(spans, "commit.intent").attributes).toEqual({ idempotency_key: idempotencyKeyDigest(job.idempotency_key), memo_key: job.memo_key, fencing_token: 1, result: "written" });
    expect(one(spans, "job.complete").attributes).toEqual({ outcome: "success", state: "succeeded" });
    // The holder span covers its children.
    for (const s of spans) expect(s.startMs, s.name).toBeGreaterThanOrEqual(attempt.startMs - 1);
  });

  it("Step 14: the opening T4 marks job.attempt (breaker_transition, breaker.opened); the probe's dequeue and its closing T4 mark theirs", async () => {
    const breaker = { failures: 1, cooldownSeconds: 0.05, window: 10, minSamples: 5, confidenceThreshold: 0.8 };
    const FAILURE: ReplayResult = { status: "failure", atStepId: "step-06", expected: "x", observed: "y", category: "unexpected-state", evidenceRef: "e" };
    const t = memory("w-breaker");
    const first = await newJob(1);
    const failing = worker("w-breaker", t, async () => ({ end: { kind: "result", result: FAILURE }, irreversibleStarted: false, confidence: 1 }), { breaker });
    expect(await failing.tick()).toBe("ran");
    expect(await row(first.id)).toMatchObject({ state: "failed" });
    const opened = one((await spansOf(t)).filter((s) => s.traceId === first.trace_id), "job.attempt");
    expect(opened.attributes).toMatchObject({ outcome: "failure", breaker_transition: "closed-open:consecutive_failures" });
    expect(opened.events).toEqual(["breaker.opened"]);

    const probe = await newJob();
    await delay(200); // past the cooldown (the database clock)
    const passing = worker("w-breaker", t, async () => ({ end: { kind: "result", result: SUCCESS }, irreversibleStarted: false, confidence: 1 }), { breaker });
    expect(await passing.tick()).toBe("ran");
    expect(await row(probe.id)).toMatchObject({ state: "succeeded" });
    const spans = (await spansOf(t)).filter((s) => s.traceId === probe.trace_id);
    expectRedacted(spans);
    const dequeued = one(spans, "job.dequeue");
    expect(dequeued.attributes).toMatchObject({ breaker_probe: "open-half_open:cooldown_elapsed" });
    expect(dequeued.events).toEqual(["breaker.probe"]);
    const closed = one(spans, "job.attempt");
    expect(closed.attributes).toMatchObject({ outcome: "success", breaker_transition: "half_open-closed:probe_succeeded" });
    expect(closed.events).toEqual(["breaker.closed"]);
  });

  it("MUTANT 15's guard: the commit-intent hook returns at once and the job path never calls flush, even when a flush would never end", async () => {
    await newJob();
    const inner = memory("w-flush");
    let flushes = 0;
    // A collector so stuck that a flush never resolves: anything in the job path that waited for one would hang.
    const stuck: Telemetry = {
      enabled: inner.enabled,
      count: (n, l, b) => inner.count(n, l, b),
      observe: (n, v) => inner.observe(n, v),
      adjust: (n, d) => inner.adjust(n, d),
      startSpan: (n, o) => inner.startSpan(n, o),
      metricsHandler: () => inner.metricsHandler(),
      registerGauges: (r, c) => inner.registerGauges(r, c),
      flush: () => {
        flushes += 1;
        return new Promise<void>(() => undefined);
      },
      shutdown: (c) => inner.shutdown(c),
    };
    const intent: string[] = [];
    const w = worker("w-flush", stuck, async (_job, options) => {
      intent.push(await Promise.race([options.commitIntent!().then(() => "returned"), delay(1500).then(() => "stuck")]));
      return { end: { kind: "result", result: SUCCESS }, irreversibleStarted: true };
    });
    const started = Date.now();
    expect(await w.tick()).toBe("ran");
    expect(intent, "the hook after T3 must hand the click on at once, never wait on telemetry").toEqual(["returned"]);
    expect(flushes, "flush is for process exit only (rule 6), never the job path").toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(byName(await spansOf(inner), "commit.intent")).toHaveLength(1);
  });
});

describe("across workers: a dead holder's spans keep their parent (Step 13b, D68)", () => {
  it("a worker dead right after its intent, recovered by a second (T6.4, verify already_done): ONE trace, the dead attempt under its own id, no orphan", async () => {
    const job = await newJob();
    const tDead = memory("w-dead");
    // The "dead" worker: writes the intent, then never returns (a frozen process). Its lease (1 s) expires.
    let intentWritten!: () => void;
    const wrote = new Promise<void>((resolve) => (intentWritten = resolve));
    const dead = worker("w-dead", tDead, async (_job, options) => {
      await options.commitIntent!();
      intentWritten();
      return new Promise<RunJobResult>(() => undefined);
    }, { leaseSeconds: 1 });
    void dead.tick();
    await wrote;
    const deadSpans = await spansOf(tDead); // what it had exported when it "died"
    await delay(1300);
    const tB = memory("w-b");
    expect(await recoverer("w-b", tB).tick()).toBe("ran");
    expect(await row(job.id)).toMatchObject({ state: "succeeded", outcome: "already_done", attempt: 1 });
    const live = await spansOf(tB);
    const spans = [...deadSpans, ...live];
    expectOneTrace(spans, job);
    expectRedacted(spans);
    // The dead worker's spans, under its attempt's id; its job.attempt never came (it never ended).
    expect(deadSpans.map((s) => s.name).sort()).toEqual(["browser.acquire", "commit.intent", "job.dequeue"]);
    for (const s of deadSpans) expect(s.parentSpanId, s.name).toBe(attemptSpanId(job.trace_id, 1));
    // The recovering worker's: job.recover, the dead attempt under ITS id (synthesized), the verify phase.
    const recovered = one(live, "job.attempt.recovered");
    expect(recovered).toMatchObject({ spanId: attemptSpanId(job.trace_id, 1), parentSpanId: job.root_span_id, instanceId: "w-b" });
    expect(recovered.attributes).toEqual({ attempt: 1, worker_id: "w-dead", fencing_token: 1, commit_intent: true, transition: "T6.4", synthesized: true });
    const attemptRow = (await pool.query<{ started_at: Date }>("SELECT started_at FROM job_attempts WHERE job_id = $1", [job.id])).rows[0]!;
    expect(Math.abs(recovered.startMs - attemptRow.started_at.getTime())).toBeLessThan(2);
    expect(recovered.endMs).toBeGreaterThanOrEqual(recovered.startMs);
    expect(one(live, "job.recover").attributes).toEqual({ transition: "T6.4", crashes: 1, lease_crashes: 0, result: "verify", worker_id: "w-b" });
    const verify = one(live, "commit.verify");
    expect(verify).toMatchObject({ spanId: phaseSpanId(job.trace_id, 2), parentSpanId: job.root_span_id });
    expect(verify.attributes).toEqual({ phase: "T6.4", result: "already_done", decision: "already_done", outcome: "already_done", worker_id: "w-b", fencing_token: 2 });
    expect(one(live, "verify.lookup")).toMatchObject({ parentSpanId: verify.spanId, attributes: { lookup_index: 1, classification: "count", count: 1 } });
    expect(one(live, "job.complete")).toMatchObject({ parentSpanId: verify.spanId, attributes: { outcome: "already_done", state: "succeeded" } });
    // The worst case: nothing of the dead worker's was exported. Still one trace, still no orphan.
    expectOneTrace(live, job);
  });

  it("a dead verifier (T6.5): its commit.verify is synthesized under the phase's id; the next phase gets its own", async () => {
    const job = await newJob();
    const a = (await dequeue(pool, { workerId: "w-a", leaseSeconds: 30 }))!;
    await writeCommitIntent(pool, { jobId: a.id, fencingToken: a.fencing_token, workerId: "w-a", leaseSeconds: 30 });
    const outcome = jobOutcomeFor({ kind: "result", result: CU_FAILURE }, { attempt: 1, maxAttempts: 3, irreversibleStarted: true });
    // T5 into w-a's own verify phase (token 2) with a 1 s lease; then w-a dies with the phase open.
    const moved = await completeIntoVerify(pool, { jobId: a.id, fencingToken: a.fencing_token, workerId: "w-a", leaseSeconds: 1, outcome });
    expect(moved.recorded).toBe(true);
    await delay(1300);
    const tB = memory("w-b");
    expect(await recoverer("w-b", tB).tick()).toBe("ran");
    expect(await row(job.id)).toMatchObject({ state: "succeeded", outcome: "already_done" });
    const spans = await spansOf(tB);
    expectRedacted(spans);
    expectOneTrace(spans, job);
    const verifies = byName(spans, "commit.verify");
    expect(verifies.map((s) => [s.spanId, s.attributes.result, s.attributes.synthesized ?? false])).toEqual([
      [phaseSpanId(job.trace_id, 2), "crashed", true],
      [phaseSpanId(job.trace_id, 3), "already_done", false],
    ]);
    expect(verifies[0]!.attributes).toEqual({ phase: "T5", result: "crashed", worker_id: "w-a", fencing_token: 2, synthesized: true });
    expect(byName(spans, "job.attempt.recovered")).toEqual([]); // the attempt row was closed by w-a's T5, not by recovery
  });

  it("a lease-lost zombie: its job.attempt has a FRESH id and lease.lost; the recovered attempt keeps the deterministic one; no id twice", async () => {
    const job = await newJob();
    const tZ = memory("w-zombie");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const zombie = worker("w-zombie", tZ, async () => {
      await gate; // frozen (docker pause) past its lease, before any intent
      return { end: { kind: "result", result: SUCCESS }, irreversibleStarted: false };
    }, { leaseSeconds: 1 });
    const zombieTick = zombie.tick();
    await delay(1300);
    const tB = memory("w-b");
    const sweep = createRecoverySweep({ pool, workerId: "w-b", leaseSeconds: 30, telemetry: tB });
    expect(await sweep()).toBeNull(); // T6.1: requeued, nothing to verify
    release();
    expect(await zombieTick).toBe("ran");
    expect(await row(job.id)).toMatchObject({ state: "queued", lease_crashes: 1 });
    const spans = await spansOf(tZ, tB);
    expectRedacted(spans);
    expectOneTrace(spans, job);
    const recovered = one(spans, "job.attempt.recovered");
    expect(recovered).toMatchObject({ spanId: attemptSpanId(job.trace_id, 1), attributes: { worker_id: "w-zombie", commit_intent: false, transition: "T6.1", synthesized: true } });
    const zombieAttempt = one(spans, "job.attempt");
    expect(zombieAttempt.spanId).not.toBe(attemptSpanId(job.trace_id, 1));
    expect(zombieAttempt).toMatchObject({ parentSpanId: job.root_span_id, events: ["lease.lost"], attributes: { worker_id: "w-zombie", outcome: "lease_lost", fencing_token: 1 } });
  });

  // D68's limit (step-13.md "Reviewer decisions on 13b", decision 2 as corrected): a worker killed right AFTER its own
  // closing write never emits the holder, and nothing else will (the row is closed), so the children it had already
  // exported are orphans. The property: every orphan is explained by that window -- its missing parent is the
  // deterministic id of the attempt THIS worker closed itself. Nothing else may produce one.
  it("the after-complete window: killed right after its own T4, its exported children are orphans, and the attempt it closed explains EVERY one", async () => {
    const job = await newJob();
    const t = memory("w-ac");
    const life = dying(t);
    const KILLED = new Error("SIGKILL at after-complete (in process)");
    // The matrix's after-complete point (fault.ts), in process: at that instant the process is gone -- no span call
    // after it reaches the exporter, and a span not yet ended never will be. What it had ended counts as exported
    // (13b's best case: the children were exported while the attempt ran).
    const fault: FaultInjector = {
      point: "after-complete",
      at: (name) => {
        if (name !== "after-complete") return;
        life.die();
        throw KILLED;
      },
      stallMs: () => 0,
      stall: async () => {},
    };
    const w = worker("w-ac", life.telemetry, async (_job, options) => {
      await options.commitIntent!();
      return { end: { kind: "result", result: SUCCESS }, irreversibleStarted: true };
    }, { fault });
    await expect(w.tick()).rejects.toBe(KILLED);
    expect(await row(job.id)).toMatchObject({ state: "succeeded", outcome: "success" }); // T4 committed before the kill
    const spans = await spansOf(t);
    expectRedacted(spans);
    // job.complete and job.attempt come after T4, so the dead worker never emitted them.
    expect(spans.map((s) => s.name).sort()).toEqual(["browser.acquire", "commit.intent", "job.dequeue"]);
    const orphans = findOrphans(spans, [job.root_span_id!]);
    expect(orphans.map((o) => o.name).sort(), "the gap is real: these are orphans").toEqual(["browser.acquire", "commit.intent", "job.dequeue"]);
    const attempts = (await pool.query("SELECT job_id, fencing_token, worker_id, ended_at, outcome FROM job_attempts WHERE job_id = $1", [job.id])).rows;
    const phases = (await pool.query("SELECT job_id, fencing_token, worker_id, ended_at, decision FROM job_verifications WHERE job_id = $1", [job.id])).rows;
    const { explained, unexplained } = explainOrphans(orphans, holderRowsFrom([job], attempts, phases));
    expect(unexplained, "an orphan from anywhere but the after-complete window").toEqual([]);
    expect(new Set(explained.map((e) => `${e.row.kind}:${e.row.fencingToken}:${e.row.workerId}:${e.row.closing}`))).toEqual(new Set(["attempt:1:w-ac:success"]));
    for (const e of explained) expect(e.orphan.parentSpanId).toBe(attemptSpanId(job.trace_id, 1));
  });

  it("the same rule over every other death in this file finds nothing to explain: a recovery's holder adopts the dead worker's children", async () => {
    // A worker dead right after its intent (before any closing write), recovered at T6.4: the T6.4 case above, with
    // the classifier instead of expectOneTrace, so the two checks agree.
    const job = await newJob();
    const tDead = memory("w-dead2");
    let intentWritten!: () => void;
    const wrote = new Promise<void>((resolve) => (intentWritten = resolve));
    void worker("w-dead2", tDead, async (_job, options) => {
      await options.commitIntent!();
      intentWritten();
      return new Promise<RunJobResult>(() => undefined);
    }, { leaseSeconds: 1 }).tick();
    await wrote;
    const deadSpans = await spansOf(tDead);
    expect(findOrphans(deadSpans, [job.root_span_id!]), "before recovery the dead worker's children have no parent yet").toHaveLength(3);
    await delay(1300);
    const tB = memory("w-b2");
    expect(await recoverer("w-b2", tB).tick()).toBe("ran");
    expect(findOrphans([...deadSpans, ...(await spansOf(tB))], [job.root_span_id!]), "after it, none").toEqual([]);
  });

  it("a dead reconciler: the next claim synthesizes its job.reconcile; the new reconcile and its lookup hang under their own id", async () => {
    const job = await newJob();
    // A succeeded job due for the reconcile pass (as after a resubmit, D50).
    await pool.query("UPDATE jobs SET state = 'succeeded', outcome = 'success', attempt = 1, reconcile_after = now() - interval '1 second' WHERE id = $1", [job.id]);
    const deadClaim = await claimReconcile(pool, { workerId: "r-dead", leaseSeconds: 1 });
    expect(deadClaim).toMatchObject({ label: "R1", fencingToken: 1 });
    await delay(1300);
    const tB = memory("w-b");
    expect(await recoverer("w-b", tB).tick()).toBe("ran");
    expect(await row(job.id)).toMatchObject({ state: "succeeded", reconcile_crashes: 1 });
    const spans = await spansOf(tB);
    expectRedacted(spans);
    expectOneTrace(spans, job);
    const reconciles = byName(spans, "job.reconcile");
    expect(reconciles.map((s) => [s.spanId, s.attributes.decision, s.attributes.synthesized ?? false])).toEqual([
      [phaseSpanId(job.trace_id, 1), "crashed", true],
      [phaseSpanId(job.trace_id, 2), "reconciled", false],
    ]);
    expect(reconciles[0]!.attributes).toMatchObject({ worker_id: "r-dead", state: "succeeded", fencing_token: 1 });
    expect(reconciles[1]!.attributes).toMatchObject({ worker_id: "w-b", state: "succeeded", reconcile_crashes: 1, fencing_token: 2 });
    expect(one(spans, "reconcile.lookup")).toMatchObject({ parentSpanId: reconciles[1]!.spanId, attributes: { classification: "count", count: 1 } });
  });
});
