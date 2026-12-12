// Dequeue against real Postgres: no job handed out twice, the per-tenant cap under concurrency, the
// write skew the tenant lock prevents (forced), fairness, atomic lease + token + attempt row,
// re-lease increments the token, the tenant-starvation fix, and the database-clock rule.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "./db.js";
import {
  CLAIM_TENANT_SQL,
  COUNT_ACTIVE_SQL,
  INSERT_ATTEMPT_SQL,
  LEASE_SQL,
  PICK_JOB_SQL,
  dequeue,
  dequeueWithInfo,
} from "./dequeue.js";
import { CLAIM_PROBE_SQL, DISPATCHABLE_SQL, claimProbe, operatorCloseBreaker } from "./breaker.js";
import { DEFAULT_BREAKER_CONFIG } from "../fleet/breaker.js";
import { createTestSchema, resetQueueTables, type TestSchema } from "./testDb.js";

let db: TestSchema;
let pool: Pool;

beforeAll(async () => {
  db = await createTestSchema("dequeue", { max: 24 });
  pool = db.pool;
});
afterAll(async () => {
  await db?.drop();
});
beforeEach(async () => {
  await resetQueueTables(pool);
});
afterEach(() => {
  vi.useRealTimers();
});

/**
 * Inserts queued jobs directly (enqueue's own behavior is tested in enqueue.db.test.ts). created_at
 * is spaced 1 ms apart in insertion order, so "oldest first" is deterministic.
 */
async function seed(tenantId: string, n: number, opts: { ageSeconds?: number; maxAttempts?: number; capability?: string } = {}): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO jobs (idempotency_key, request_hash, tenant_id, capability_id, params, trace_id, max_attempts, created_at)
     SELECT 'k-' || gen_random_uuid(), $2, $1, $7, '{}', $3, $5,
            now() - make_interval(secs => $4) + (g * interval '1 millisecond')
     FROM generate_series(1, $6) AS g
     ORDER BY g
     RETURNING id`,
    [tenantId, randomBytes(32).toString("hex"), randomBytes(16).toString("hex"), opts.ageSeconds ?? 0, opts.maxAttempts ?? 3, n, opts.capability ?? "transfer"],
  );
  return rows.map((r) => r.id);
}

const activeCount = async (tenantId: string) =>
  (await pool.query<{ n: number }>(COUNT_ACTIVE_SQL, [tenantId])).rows[0]!.n;

const setCap = (tenantId: string, cap: number) =>
  pool.query("UPDATE tenants SET max_concurrent = $2 WHERE id = $1", [tenantId, cap]);

const complete = (id: string) =>
  pool.query("UPDATE jobs SET state = 'succeeded', lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE id = $1", [id]);

describe("dequeue", () => {
  it("16 concurrent dequeuers over 300 jobs: every job handed out exactly once, token 1, attempt 1, one attempt row each", async () => {
    for (const t of ["tenant-a", "tenant-b", "tenant-c"]) {
      await setCap(t, 100);
      await seed(t, 100);
    }
    const seen: string[] = [];
    await Promise.all(
      Array.from({ length: 16 }, async (_, w) => {
        for (;;) {
          const job = await dequeue(pool, { workerId: `w${w}` });
          if (!job) return;
          seen.push(job.id);
          await complete(job.id);
        }
      }),
    );
    expect(seen).toHaveLength(300);
    expect(new Set(seen).size).toBe(300);
    const jobs = await pool.query("SELECT state, fencing_token, attempt, count(*)::int AS n FROM jobs GROUP BY 1, 2, 3");
    expect(jobs.rows).toEqual([{ state: "succeeded", fencing_token: 1, attempt: 1, n: 300 }]);
    const attempts = await pool.query("SELECT count(*)::int AS n, count(DISTINCT job_id)::int AS jobs FROM job_attempts");
    expect(attempts.rows[0]).toEqual({ n: 300, jobs: 300 });
  }, 60_000);

  it("the cap holds under concurrency: 8 dequeuers, cap 2 -> never more than 2 active (sampled), and exactly 2 once drained", async () => {
    const ROUNDS = 10;
    await seed("tenant-a", ROUNDS * 2);
    let sampling = true;
    let maxSeen = 0;
    const sampler = (async () => {
      while (sampling) {
        maxSeen = Math.max(maxSeen, await activeCount("tenant-a"));
      }
    })();
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const got = (await Promise.all(Array.from({ length: 8 }, (_, w) => dequeue(pool, { workerId: `w${w}` })))).filter(Boolean);
        // A dequeuer that finds the tenant row locked by another skips it and may return null even
        // while a slot is free, so a concurrent burst leases 1 or 2 -- never more.
        expect(got.length).toBeGreaterThanOrEqual(1);
        expect(got.length).toBeLessThanOrEqual(2);
        expect(await activeCount("tenant-a")).toBeLessThanOrEqual(2);
        // Drain: sequential dequeues fill the remaining slot, then return null.
        while (await dequeue(pool, { workerId: "drain" })) {
          /* keep going */
        }
        expect(await activeCount("tenant-a")).toBe(2);
        // Free both slots for the next round.
        await pool.query("UPDATE jobs SET state = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE state = 'running'");
      }
    } finally {
      sampling = false;
      await sampler;
    }
    expect(maxSeen).toBe(2);
  }, 60_000);

  it("the write skew, forced: the count-only variant lets 3 run under cap 2; the real dequeue keeps 2", async () => {
    // tenant-a: cap 2, one job already running, three queued.
    const [running] = await seed("tenant-a", 1, { ageSeconds: 100 });
    await pool.query("UPDATE jobs SET state = 'running', attempt = 1, lease_owner = 'w0', lease_expires_at = now() + interval '30 s' WHERE id = $1", [running]);
    await seed("tenant-a", 3);

    // Count-only variant, interleaved by hand: both count 1 (< 2), both pick, both commit.
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("BEGIN");
      await b.query("BEGIN");
      expect((await a.query(COUNT_ACTIVE_SQL, ["tenant-a"])).rows[0].n).toBe(1);
      expect((await b.query(COUNT_ACTIVE_SQL, ["tenant-a"])).rows[0].n).toBe(1);
      const ja = (await a.query(PICK_JOB_SQL, ["tenant-a"])).rows[0].id;
      const jb = (await b.query(PICK_JOB_SQL, ["tenant-a"])).rows[0].id;
      expect(ja).not.toBe(jb);
      await a.query(LEASE_SQL, [ja, "wa", 30]);
      await b.query(LEASE_SQL, [jb, "wb", 30]);
      await a.query("COMMIT");
      await b.query("COMMIT");
      expect(await activeCount("tenant-a")).toBe(3); // the cap is broken

      // Reset to 1 running, then the same race with the real protocol: A holds the tenant claim
      // (real CLAIM_TENANT_SQL) when B's real dequeue() runs.
      await pool.query("UPDATE jobs SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, attempt = 0 WHERE id = ANY($1)", [[ja, jb]]);
      await a.query("BEGIN");
      const claim = await a.query(CLAIM_TENANT_SQL, [[]]);
      expect(claim.rows[0].id).toBe("tenant-a");
      expect(await dequeue(pool, { workerId: "wb" })).toBeNull(); // tenant row locked by A: skipped
      expect((await a.query(COUNT_ACTIVE_SQL, ["tenant-a"])).rows[0].n).toBe(1);
      const pick = (await a.query(PICK_JOB_SQL, ["tenant-a"])).rows[0].id;
      const leased = (await a.query(LEASE_SQL, [pick, "wa", 30])).rows[0];
      await a.query(INSERT_ATTEMPT_SQL, [pick, leased.attempt, "wa", leased.fencing_token, leased.trace_id]);
      await a.query("COMMIT");
      expect(await dequeue(pool, { workerId: "wb" })).toBeNull(); // recount says 2 >= 2
      expect(await activeCount("tenant-a")).toBe(2);
    } finally {
      a.release();
      b.release();
    }
  });

  it("fairness: the tenant with the oldest waiting job goes first; a tenant at its cap is skipped for one with room", async () => {
    await seed("tenant-b", 1, { ageSeconds: 10 });
    const [oldestA] = await seed("tenant-a", 3, { ageSeconds: 20 });
    const first = await dequeue(pool, { workerId: "w1" });
    expect(first!.id).toBe(oldestA);

    await setCap("tenant-a", 1); // tenant-a now at its cap (1 running), though it has older jobs
    const second = await dequeue(pool, { workerId: "w2" });
    expect(second!.tenant_id).toBe("tenant-b");
    expect(await dequeue(pool, { workerId: "w3" })).toBeNull();
  });

  it("verifying (and committing) count toward max_concurrent (reviewer decision 4)", async () => {
    const [j1, j2] = await seed("tenant-a", 3);
    await pool.query(
      `UPDATE jobs SET state = 'verifying', attempt = 1, lease_owner = 'w', lease_expires_at = now() + interval '30 s' WHERE id = $1`,
      [j1],
    );
    await pool.query(
      `UPDATE jobs SET state = 'committing', commit_intent_at = now(), attempt = 1, lease_owner = 'w', lease_expires_at = now() + interval '30 s' WHERE id = $1`,
      [j2],
    );
    expect(await dequeue(pool, { workerId: "w" })).toBeNull();
  });

  it("lease, token and attempt row are written together, expiry from the database clock", async () => {
    const [id] = await seed("tenant-a", 1);
    const job = await dequeue(pool, { workerId: "worker-7", leaseSeconds: 30 });
    expect(job).toMatchObject({ id, state: "running", attempt: 1, fencing_token: 1, lease_owner: "worker-7" });
    const { rows } = await pool.query(
      "SELECT extract(epoch FROM lease_expires_at - now())::float AS secs FROM jobs WHERE id = $1",
      [id],
    );
    expect(rows[0].secs).toBeGreaterThan(28);
    expect(rows[0].secs).toBeLessThanOrEqual(30);
    const attempts = await pool.query("SELECT job_id, attempt, worker_id, fencing_token, trace_id FROM job_attempts");
    expect(attempts.rows).toEqual([{ job_id: id, attempt: 1, worker_id: "worker-7", fencing_token: 1, trace_id: job!.trace_id }]);
  });

  it("a failure between the lease (4) and the attempt row (5) rolls back both: job queued, token 0, no attempt row", async () => {
    const [id] = await seed("tenant-a", 1);
    // Test-only constraint makes step (5) fail for this worker id, after step (4) has run.
    await pool.query("ALTER TABLE job_attempts ADD CONSTRAINT test_fail_step5 CHECK (worker_id <> 'doomed')");
    try {
      await expect(dequeue(pool, { workerId: "doomed" })).rejects.toThrow(/test_fail_step5/);
    } finally {
      await pool.query("ALTER TABLE job_attempts DROP CONSTRAINT test_fail_step5");
    }
    const job = (await pool.query("SELECT state, fencing_token, attempt, lease_owner FROM jobs WHERE id = $1", [id])).rows[0];
    expect(job).toEqual({ state: "queued", fencing_token: 0, attempt: 0, lease_owner: null });
    expect((await pool.query("SELECT count(*)::int AS n FROM job_attempts")).rows[0].n).toBe(0);
    // The pool connection is healthy and the job is still dequeueable.
    expect((await dequeue(pool, { workerId: "fine" }))!.id).toBe(id);
  });

  it("re-dequeue after a requeue (standing in for Day-2 recovery) -> fencing_token 2, attempt 2, a second attempt row", async () => {
    const [id] = await seed("tenant-a", 1);
    await dequeue(pool, { workerId: "w1" });
    await pool.query("UPDATE jobs SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1", [id]);
    const again = await dequeue(pool, { workerId: "w2" });
    expect(again).toMatchObject({ id, fencing_token: 2, attempt: 2, lease_owner: "w2" });
    const attempts = await pool.query("SELECT attempt, worker_id, fencing_token FROM job_attempts ORDER BY attempt");
    expect(attempts.rows).toEqual([
      { attempt: 1, worker_id: "w1", fencing_token: 1 },
      { attempt: 2, worker_id: "w2", fencing_token: 2 },
    ]);
  });
});

describe("reviewer decision 6: tenant starvation", () => {
  it("tenant-a's queued job row locked by another open transaction: dequeue still returns tenant-b's job", async () => {
    const [aJob] = await seed("tenant-a", 1, { ageSeconds: 60 }); // oldest: the claim picks tenant-a first
    const [bJob] = await seed("tenant-b", 1);
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM jobs WHERE id = $1 FOR UPDATE", [aJob]);
      const got = await dequeue(pool, { workerId: "w1" });
      expect(got!.id).toBe(bJob);
      // tenant-a's claim was rolled back: no lease, no attempt row for it.
      expect((await pool.query("SELECT state, fencing_token FROM jobs WHERE id = $1", [aJob])).rows[0]).toEqual({
        state: "queued",
        fencing_token: 0,
      });
      // Only tenant-a has work left and its row is still locked: null, promptly, no hang.
      expect(await dequeue(pool, { workerId: "w2" })).toBeNull();
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    expect((await dequeue(pool, { workerId: "w3" }))!.id).toBe(aJob);
  });

  it("an exhausted job can never sit in 'queued', so it can't make a tenant look like it has work", async () => {
    const [id] = await seed("tenant-a", 1, { maxAttempts: 1 });
    await dequeue(pool, { workerId: "w1" }); // attempt 1 of 1
    await expect(
      pool.query("UPDATE jobs SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1", [id]),
    ).rejects.toThrow(/jobs_queued_has_attempts_left/);
    await pool.query("UPDATE jobs SET state = 'failed', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1", [id]);
    const [bJob] = await seed("tenant-b", 1);
    expect((await dequeue(pool, { workerId: "w2" }))!.id).toBe(bJob);
  });

  it("several tenants each blocked (row locked / at cap): dequeue walks past all of them to the one with work", async () => {
    const [aJob] = await seed("tenant-a", 1, { ageSeconds: 60 });
    const [bRunning] = await seed("tenant-b", 1, { ageSeconds: 50 });
    await seed("tenant-b", 1, { ageSeconds: 40 });
    const [cJob] = await seed("tenant-c", 1);
    await setCap("tenant-b", 1);
    await pool.query("UPDATE jobs SET state = 'running', attempt = 1, lease_owner = 'w', lease_expires_at = now() + interval '30 s' WHERE id = $1", [bRunning]);
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE", [aJob]);
      expect((await dequeue(pool, { workerId: "w" }))!.id).toBe(cJob);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
  });
});

describe("reviewer decision 7: the database clock, never the worker's", () => {
  it("a worker whose clock is an hour ahead still gets a lease of ~30 s by the database's now()", async () => {
    await seed("tenant-a", 1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 3_600_000));
    const job = await dequeue(pool, { workerId: "skewed" });
    vi.useRealTimers();
    const { rows } = await pool.query("SELECT extract(epoch FROM lease_expires_at - now())::float AS secs FROM jobs WHERE id = $1", [
      job!.id,
    ]);
    expect(rows[0].secs).toBeGreaterThan(28);
    expect(rows[0].secs).toBeLessThanOrEqual(30);
  });

  it("no dequeue statement takes a timestamp parameter: expiry is now() + an interval", () => {
    expect(LEASE_SQL).toMatch(/lease_expires_at = now\(\) \+ make_interval\(secs => \$3\)/);
    for (const sql of [CLAIM_TENANT_SQL, COUNT_ACTIVE_SQL, PICK_JOB_SQL, LEASE_SQL, INSERT_ATTEMPT_SQL, DISPATCHABLE_SQL("q"), CLAIM_PROBE_SQL]) {
      expect(sql).not.toMatch(/::timestamptz|to_timestamp/);
    }
  });
});

describe("the requeue backoff (Step 10, D49): a queued job is not dequeued before its not_before", () => {
  const holdBack = (id: string, seconds: number) => pool.query("UPDATE jobs SET not_before = now() + make_interval(secs => $2) WHERE id = $1", [id, seconds]);

  it("a job whose not_before is in the future is skipped; once it has passed (database clock) the job is leased and not_before is cleared", async () => {
    const [id] = await seed("tenant-a", 1);
    await holdBack(id!, 30);
    expect(await dequeue(pool, { workerId: "w" })).toBeNull();
    await pool.query("UPDATE jobs SET not_before = now() - interval '1 millisecond' WHERE id = $1", [id]);
    const job = await dequeue(pool, { workerId: "w" });
    expect(job).toMatchObject({ id, state: "running", attempt: 1, not_before: null });
  });

  it("a held-back job does not block the next due one of the same tenant: the oldest DUE job is picked", async () => {
    const [older, newer] = await seed("tenant-a", 2);
    await holdBack(older!, 60);
    expect((await dequeue(pool, { workerId: "w" }))!.id).toBe(newer);
    expect(await dequeue(pool, { workerId: "w" })).toBeNull();
  });

  it("the tenant claim skips a tenant whose only queued jobs are not due: another tenant's younger due job is leased, and that tenant is never claimed in vain", async () => {
    const [heldA] = await seed("tenant-a", 1, { ageSeconds: 100 }); // the oldest queued job overall
    const [dueB] = await seed("tenant-b", 1);
    await holdBack(heldA!, 60);
    // CLAIM_TENANT_SQL alone: tenant-a is not even a candidate (its EXISTS and its ORDER BY see due jobs only).
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const claimed = await client.query<{ id: string }>(CLAIM_TENANT_SQL, [[]]);
      expect(claimed.rows.map((r) => r.id)).toEqual(["tenant-b"]);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect((await dequeue(pool, { workerId: "w" }))!.id).toBe(dueB);
    expect(await dequeue(pool, { workerId: "w" })).toBeNull();
  });

  it("fairness counts only due work: a tenant's held-back OLD job does not put its younger due job first", async () => {
    const [heldA] = await seed("tenant-a", 1, { ageSeconds: 100 });
    const [dueA] = await seed("tenant-a", 1, { ageSeconds: 10 });
    const [dueB] = await seed("tenant-b", 1, { ageSeconds: 50 });
    await holdBack(heldA!, 60);
    // By due work, tenant-b (50 s) waits longer than tenant-a (10 s); counting heldA would put tenant-a first.
    expect((await dequeue(pool, { workerId: "w" }))!.id).toBe(dueB);
    expect((await dequeue(pool, { workerId: "w" }))!.id).toBe(dueA);
  });
});

describe("the circuit breaker (Step 14, D75): held jobs, the probe claim, one breaker per (capability, tenant)", () => {
  /** An open breaker whose cooldown ends `untilSeconds` from now (database clock; negative: already cooled). */
  const openBreaker = (capability: string, tenant: string, untilSeconds: number) =>
    pool.query(
      `INSERT INTO breakers (capability_id, tenant_id, state, consecutive_failures, opened_at, open_until, opened_count, last_reason)
       VALUES ($1, $2, 'open', 5, now(), now() + make_interval(secs => $3), 1, 'consecutive_failures')`,
      [capability, tenant, untilSeconds],
    );
  const breaker = async (capability: string, tenant: string) =>
    (await pool.query("SELECT state, probe_job_id, probe_started_at, last_reason FROM breakers WHERE capability_id = $1 AND tenant_id = $2", [capability, tenant])).rows[0];
  const events = async () =>
    (await pool.query("SELECT capability_id, tenant_id, from_state, to_state, reason, job_id, worker_id FROM breaker_events ORDER BY id")).rows;
  const requeue = (id: string) =>
    pool.query("UPDATE jobs SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE id = $1", [id]);

  it("an open breaker holds only its own (capability, tenant): the same capability at another tenant and another capability at the same tenant still run", async () => {
    await openBreaker("transfer", "tenant-a", 60);
    const [heldA] = await seed("tenant-a", 1, { ageSeconds: 100 });
    const [lookupA] = await seed("tenant-a", 1, { ageSeconds: 50, capability: "member-lookup" });
    const [transferB] = await seed("tenant-b", 1, { ageSeconds: 10 });
    const got = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const r = await dequeueWithInfo(pool, { workerId: "w" });
      if (r) {
        expect(r.probe).toBeNull();
        got.add(r.job.id);
      }
    }
    expect(got).toEqual(new Set([lookupA, transferB]));
    const held = (await pool.query("SELECT state FROM jobs WHERE id = $1", [heldA])).rows[0];
    expect(held).toEqual({ state: "queued" }); // held, not failed or moved: it takes no slot
    expect(await events()).toEqual([]);
  });

  it("no starvation: a tenant whose only due jobs are held is never claimed in vain; another tenant's younger job is leased", async () => {
    await openBreaker("transfer", "tenant-a", 60);
    await seed("tenant-a", 3, { ageSeconds: 100 }); // the oldest queued jobs overall, all held
    const [dueB] = await seed("tenant-b", 1);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const claimed = await client.query<{ id: string }>(CLAIM_TENANT_SQL, [[]]);
      expect(claimed.rows.map((r) => r.id)).toEqual(["tenant-b"]);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect((await dequeue(pool, { workerId: "w" }))!.id).toBe(dueB);
    expect(await dequeue(pool, { workerId: "w" })).toBeNull();
  });

  it("once the cooldown has passed (database clock), exactly one job becomes the probe: half_open, one event, every other job of that breaker held", async () => {
    await openBreaker("transfer", "tenant-a", -1);
    const [first, second, third] = await seed("tenant-a", 3);
    const r = await dequeueWithInfo(pool, { workerId: "w-probe" });
    expect(r!.job.id).toBe(first);
    expect(r!.probe).toMatchObject({
      capabilityId: "transfer",
      tenantId: "tenant-a",
      jobId: first,
      transition: { from: "open", to: "half_open", reason: "cooldown_elapsed" },
    });
    const row = await breaker("transfer", "tenant-a");
    expect(row).toMatchObject({ state: "half_open", probe_job_id: first, last_reason: "cooldown_elapsed" });
    expect(row.probe_started_at).toBeInstanceOf(Date);
    expect(await events()).toEqual([
      { capability_id: "transfer", tenant_id: "tenant-a", from_state: "open", to_state: "half_open", reason: "cooldown_elapsed", job_id: first, worker_id: "w-probe" },
    ]);
    expect(await dequeue(pool, { workerId: "w" })).toBeNull();
    const queued = (await pool.query("SELECT id FROM jobs WHERE state = 'queued' ORDER BY created_at")).rows.map((x) => x.id);
    expect(queued).toEqual([second, third]);
  });

  it("the probe, requeued (a crash), is dispatched again and is still the probe: no second claim, no event, attempt 2", async () => {
    await openBreaker("transfer", "tenant-a", -1);
    const [probe] = await seed("tenant-a", 2);
    expect((await dequeueWithInfo(pool, { workerId: "w1" }))!.job.id).toBe(probe);
    await requeue(probe!);
    const again = await dequeueWithInfo(pool, { workerId: "w2" });
    expect(again!.job).toMatchObject({ id: probe, attempt: 2, fencing_token: 2 });
    expect(again!.probe).toBeNull();
    expect(await breaker("transfer", "tenant-a")).toMatchObject({ state: "half_open", probe_job_id: probe });
    expect(await events()).toHaveLength(1);
  });

  it("16 concurrent dequeuers on a cooled breaker with 20 jobs: exactly one probe leased, one event", async () => {
    await openBreaker("transfer", "tenant-a", -1);
    await seed("tenant-a", 20);
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => dequeueWithInfo(pool, { workerId: `w${i}` })));
    const leased = results.filter((r) => r !== null);
    expect(leased).toHaveLength(1);
    expect(leased[0]!.probe?.transition.to).toBe("half_open");
    expect(await events()).toHaveLength(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM jobs WHERE state = 'running'")).rows[0]).toEqual({ n: 1 });
    expect(await dequeue(pool, { workerId: "late" })).toBeNull();
  });

  it("an operator close between the pick and the probe claim: the claim matches 0 rows and writes nothing; the next dequeue leases the job normally", async () => {
    await openBreaker("transfer", "tenant-a", -1);
    const [job] = await seed("tenant-a", 1);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const picked = (await client.query<{ id: string; breaker_state: string }>(PICK_JOB_SQL, ["tenant-a"])).rows[0];
      expect(picked).toMatchObject({ id: job, breaker_state: "open" });
      // The pick locked the job row only; the operator's close takes the breaker row and does not wait.
      const closed = await operatorCloseBreaker(pool, { capabilityId: "transfer", tenantId: "tenant-a" }, "operator:test", "test: close between pick and claim");
      expect(closed.change?.transition).toEqual({ from: "open", to: "closed", reason: "operator" });
      const claim = await claimProbe(client, { capabilityId: "transfer", tenantId: "tenant-a" }, job!, { workerId: "w", config: DEFAULT_BREAKER_CONFIG });
      expect(claim).toBeNull();
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await breaker("transfer", "tenant-a")).toMatchObject({ state: "closed", probe_job_id: null });
    expect((await events()).map((e) => e.reason)).toEqual(["operator"]);
    const r = await dequeueWithInfo(pool, { workerId: "w" });
    expect(r).toMatchObject({ job: { id: job }, probe: null });
  });

  it("a breaker still cooling down holds even its oldest job, by the database's clock (a worker clock an hour ahead changes nothing)", async () => {
    vi.useFakeTimers({ now: Date.now() + 3600_000, toFake: ["Date"] });
    await openBreaker("transfer", "tenant-a", 30);
    await seed("tenant-a", 1);
    expect(await dequeue(pool, { workerId: "w" })).toBeNull();
  });
});

describe("argument checks", () => {
  it("rejects a missing worker id and an out-of-range lease", async () => {
    await expect(dequeue(pool, { workerId: "" })).rejects.toThrow(/workerId/);
    await expect(dequeue(pool, { workerId: "w", leaseSeconds: 0 })).rejects.toThrow(RangeError);
    await expect(dequeue(pool, { workerId: "w", leaseSeconds: 1.5 })).rejects.toThrow(RangeError);
  });
});
