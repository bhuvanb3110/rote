// Model vs real (D39; docs/history/plans/step-14.md section 8): random command sequences run side by side on the pure breaker
// (src/fleet/breaker.ts) and on the real SQL (src/queue/breaker.ts, the real dequeue), against Postgres. After every
// command the database row must equal the model's row, and at the end breaker_events must list exactly the model's
// transitions. Commands: a signal (from the probe or a straggler, any outcome and confidence), a cooldown expiry, a
// dequeue (which claims the probe when the breaker is open and cooled), a lost probe (the probe job ends without its
// own signal, then the sweep), an operator close. The reached paths are printed (D60).
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTransaction, type Pool } from "../queue/db.js";
import { dequeueWithInfo } from "../queue/dequeue.js";
import { DISPATCHABLE_SQL, operatorCloseBreaker, readBreakers, recordBreakerSignal, sweepLostProbes, type BreakerKey } from "../queue/breaker.js";
import { createTestSchema, resetQueueTables, type TestSchema } from "../queue/testDb.js";
import { printCoverage } from "../testing/coverage.js";
import {
  CLOSED_ROW,
  dispatchable,
  onOperatorClose,
  onProbeClaim,
  onProbeLost,
  onSignal,
  type BreakerConfig,
  type BreakerRow,
  type BreakerSignal,
  type BreakerStep,
  type BreakerTransition,
} from "./breaker.js";

const SEED = 20261214;
const KEY: BreakerKey = { capabilityId: "transfer", tenantId: "tenant-a" };
// Small settings, so a short sequence reaches every state. The cooldown is long: only the "cool" command ends it.
const CFG: BreakerConfig = { failures: 2, cooldownSeconds: 600, window: 3, minSamples: 2, confidenceThreshold: 0.8 };
const JOBS = 40; // more than any sequence can dequeue, so the queue never runs dry

let db: TestSchema;
let pool: Pool;

beforeAll(async () => {
  db = await createTestSchema("breaker_mvr", { max: 8 });
  pool = db.pool;
});
afterAll(async () => {
  await db?.drop();
});
beforeEach(async () => {
  await resetQueueTables(pool);
});

type Command =
  | { kind: "signal"; from: "probe" | "straggler"; signal: BreakerSignal }
  | { kind: "cool" }
  | { kind: "dequeue" }
  | { kind: "lose" }
  | { kind: "operator" };

const signalArb: fc.Arbitrary<BreakerSignal> = fc.oneof(
  fc.constant<BreakerSignal>({ kind: "failure" }),
  fc.constantFrom<number | undefined>(undefined, 0, 0.5, 0.8, 1).map((c): BreakerSignal => (c === undefined ? { kind: "success" } : { kind: "success", confidence: c })),
);
const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("signal" as const), from: fc.constantFrom("probe" as const, "straggler" as const), signal: signalArb }) },
  { weight: 2, arbitrary: fc.constant({ kind: "cool" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "dequeue" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "lose" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "operator" as const }) },
);
/** "cool, then dequeue" as one generated item: without it a random mix rarely reaches half-open before it ends. */
const withProbes: fc.Arbitrary<Command[]> = fc
  .array(fc.oneof({ weight: 5, arbitrary: commandArb.map((c) => [c]) }, { weight: 2, arbitrary: fc.constant<Command[]>([{ kind: "cool" }, { kind: "dequeue" }]) }), {
    minLength: 1,
    maxLength: 25,
  })
  .map((groups) => groups.flat());

async function seedJobs(): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO jobs (idempotency_key, request_hash, tenant_id, capability_id, params, trace_id, created_at)
     SELECT 'k-' || gen_random_uuid(), repeat('a', 64), $1, $2, '{}', repeat('b', 32), now() - interval '1 hour' + (g * interval '1 millisecond')
     FROM generate_series(1, $3) AS g ORDER BY g RETURNING id`,
    [KEY.tenantId, KEY.capabilityId, JOBS],
  );
  return rows.map((r) => r.id);
}

const finish = (jobId: string) =>
  pool.query("UPDATE jobs SET state = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1 AND state = 'running'", [jobId]);

async function realRow(): Promise<BreakerRow> {
  const found = (await readBreakers(pool)).find((b) => b.capabilityId === KEY.capabilityId && b.tenantId === KEY.tenantId);
  return found ? found.row : { ...CLOSED_ROW, recentConfidence: [] };
}

async function run(commands: Command[], counts: Map<string, number>): Promise<void> {
  // DELETE, not resetQueueTables' TRUNCATE: 200 TRUNCATEs (new files, fsyncs) made this file swing from 15 s to over
  // 2 minutes on Docker Desktop's disk. The tenants stay as beforeEach seeded them.
  await pool.query("DELETE FROM breaker_events; DELETE FROM breakers; DELETE FROM job_attempts; DELETE FROM jobs;");
  const jobs = await seedJobs();
  const straggler = jobs[jobs.length - 1]!; // never dequeued (oldest first; fewer dequeues than jobs)
  let model: BreakerRow = { ...CLOSED_ROW, recentConfidence: [] };
  let cooled = false;
  const transitions: BreakerTransition[] = [];
  const bump = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
  const ctx = { workerId: "w-mvr", config: CFG };

  for (const cmd of commands) {
    let step: BreakerStep = { row: model, transition: null, opens: false };
    switch (cmd.kind) {
      case "signal": {
        const jobId = cmd.from === "probe" && model.probeJobId ? model.probeJobId : straggler;
        step = onSignal(model, jobId, cmd.signal, CFG);
        const change = await withTransaction(pool, (c) => recordBreakerSignal(c, KEY, jobId, cmd.signal, ctx));
        expect(change?.transition ?? null).toEqual(step.transition);
        // The probe's own completion (T4 in the worker) also ends the job, which frees its tenant slot.
        if (jobId === model.probeJobId) await finish(jobId);
        break;
      }
      case "cool":
        await pool.query("UPDATE breakers SET open_until = now() - interval '1 millisecond' WHERE state = 'open'");
        if (model.state === "open") cooled = true;
        bump("cool");
        break;
      case "dequeue": {
        const got = await dequeueWithInfo(pool, { workerId: "w-mvr", breakerConfig: CFG });
        // The model's dequeue: the oldest queued job, if its breaker lets it go (a half-open breaker's probe is running).
        const next = model.state === "half_open" ? null : "next";
        const expectLease = next !== null && dispatchable(model, next, cooled);
        expect(got !== null).toBe(expectLease);
        if (got) {
          if (model.state === "open") {
            step = onProbeClaim(model, got.job.id);
            expect(got.probe?.transition).toEqual(step.transition);
            bump("dequeue:probe-claimed");
          } else {
            expect(got.probe).toBeNull();
            // An ordinary job: finish it at once (no signal: its outcome is beside the point here), freeing the slot.
            await finish(got.job.id);
            bump("dequeue:ordinary");
          }
        } else bump(`dequeue:held-${model.state}`);
        break;
      }
      case "lose": {
        // The probe job ends by another path (verified after a kill, the crash cap): no signal of its own.
        if (model.probeJobId) {
          await finish(model.probeJobId);
          step = onProbeLost(model);
        }
        const changes = await sweepLostProbes(pool, ctx);
        expect(changes.map((c) => c.transition)).toEqual(step.transition ? [step.transition] : []);
        break;
      }
      case "operator": {
        step = onOperatorClose(model);
        const closed = await operatorCloseBreaker(pool, KEY, "operator:mvr", "model vs real", CFG);
        expect(closed.change?.transition ?? null).toEqual(step.transition);
        // The abandoned probe finishes later as a straggler; finish it now so it holds no slot.
        if (model.probeJobId) await finish(model.probeJobId);
        break;
      }
    }
    if (step.transition) {
      transitions.push(step.transition);
      bump(`${step.transition.from}-${step.transition.to}:${step.transition.reason}`);
    }
    if (step.opens) cooled = false;
    model = step.row;
    expect(await realRow()).toEqual(model);
    // The predicate itself, job by job: the pure `dispatchable` and DISPATCHABLE_SQL agree on the probe (if any), the
    // straggler and the next queued job.
    const ids = [...new Set([straggler, jobs[0]!, ...(model.probeJobId ? [model.probeJobId] : [])])];
    const sql = (await pool.query<{ id: string; ok: boolean }>(`SELECT q.id, ${DISPATCHABLE_SQL("q")} AS ok FROM jobs q WHERE q.id = ANY($1::uuid[])`, [ids])).rows;
    for (const r of sql) expect(r.ok, `dispatchable(${r.id === model.probeJobId ? "probe" : "job"})`).toBe(dispatchable(model, r.id, cooled));
    bump("predicate-compared");
  }

  const events = (await pool.query("SELECT from_state, to_state, reason FROM breaker_events ORDER BY id")).rows;
  expect(events).toEqual(transitions.map((t) => ({ from_state: t.from, to_state: t.to, reason: t.reason })));
  // The database's own bookkeeping agrees with the state it reached.
  const [b] = await readBreakers(pool);
  if (b) {
    if (b.row.state === "open") expect(b.openedAt).toBeInstanceOf(Date);
    if (b.row.state === "open") expect(b.openUntil).toBeInstanceOf(Date);
    if (b.row.state === "closed") expect(b.openedAt).toBeNull();
    expect(b.probeStartedAt !== null).toBe(b.row.state === "half_open");
  }
}

const WATCHED = [
  "closed-open:consecutive_failures",
  "closed-open:low_confidence",
  "open-half_open:cooldown_elapsed",
  "half_open-closed:probe_succeeded",
  "half_open-open:probe_failed",
  "half_open-open:probe_low_confidence",
  "half_open-open:probe_lost",
  "open-closed:operator",
  "half_open-closed:operator",
  "dequeue:ordinary",
  "dequeue:probe-claimed",
  "dequeue:held-open",
  "dequeue:held-half_open",
];

describe("the breaker: the pure machine and the real SQL agree, command by command (D39)", () => {
  it("random sequences: same row after every command, same breaker_events at the end, every path reached", async () => {
    const counts = new Map<string, number>();
    await fc.assert(
      fc.asyncProperty(withProbes, (commands) => run(commands, counts)),
      { numRuns: 200, seed: SEED },
    );
    printCoverage("breaker model vs real, 200 sequences", counts, WATCHED);
    for (const path of WATCHED) expect(counts.has(path), `never reached: ${path}`).toBe(true);
  }, 300_000);
});
