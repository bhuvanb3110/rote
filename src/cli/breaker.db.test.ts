// `rote breaker status|close` (docs/history/plans/step-14.md section 6), as a real process against a test schema, like the
// `jobs reverify` test in src/worker/verify.db.test.ts.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "../queue/db.js";
import { createTestSchema, resetQueueTables, testDatabaseUrl, type TestSchema } from "../queue/testDb.js";

const run = promisify(execFile);
let db: TestSchema;
let pool: Pool;
let url: string;

beforeAll(async () => {
  db = await createTestSchema("cli_breaker", { max: 4 });
  pool = db.pool;
  const u = new URL(testDatabaseUrl());
  u.searchParams.set("options", `-c search_path=${db.schema}`);
  url = u.toString();
});
afterAll(async () => {
  await db?.drop();
});
beforeEach(async () => {
  await resetQueueTables(pool);
});

const cli = (...args: string[]) =>
  run(process.execPath, ["--import", "tsx", "src/cli/index.ts", "breaker", ...args, "--database-url", url], { env: { ...process.env, ROTE_BREAKER_MIN_SAMPLES: "2" } }).then(
    (r) => ({ code: 0, out: r.stdout + r.stderr }),
    (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }),
  );

async function openBreaker(tenant: string): Promise<void> {
  await pool.query(
    `INSERT INTO breakers (capability_id, tenant_id, state, consecutive_failures, recent_confidence, opened_at, open_until, opened_count, last_reason)
     VALUES ('transfer', $1, 'open', 5, '{0.5,0.5}', now(), now() + interval '45 seconds', 1, 'consecutive_failures')`,
    [tenant],
  );
}

describe("rote breaker", () => {
  it("status: exit 0 with no breakers; exit 1 and a row per breaker when one is not closed; --json", async () => {
    expect(await cli("status")).toMatchObject({ code: 0, out: expect.stringContaining("no breakers yet") });
    const insertedAt = Date.now();
    await openBreaker("tenant-b");
    const table = await cli("status");
    const elapsedSeconds = (Date.now() - insertedAt) / 1000;
    expect(table.code).toBe(1);
    // The cooldown left counts down in wall time while the CLI process starts (several seconds on a loaded
    // machine), so it is bounded by the time this test measured, not pinned to "4x s" (D86: that pin failed once
    // with "39 s"). One second of slack: Postgres's clock (in Docker's VM) and this process's clock can differ.
    const row = table.out.match(/transfer\s+tenant-b\s+open\s+5\s+0\.50\s+(\d+) s\s+0\s+1\s+consecutive_failures/);
    expect(row, table.out).not.toBeNull();
    const cooldownLeft = Number(row?.[1]);
    expect(cooldownLeft).toBeLessThanOrEqual(45);
    expect(cooldownLeft).toBeGreaterThanOrEqual(Math.floor(45 - elapsedSeconds) - 1);
    const json = await cli("status", "--json");
    expect(JSON.parse(json.out)).toEqual([
      expect.objectContaining({ capability: "transfer", tenant: "tenant-b", state: "open", consecutiveFailures: 5, rollingConfidence: 0.5, heldJobs: 0, openedCount: 1 }),
    ]);
  }, 60_000);

  it("close: needs --tenant and --reason; closes one breaker with one operator event carrying the reason; an unknown breaker is exit 1", async () => {
    await openBreaker("tenant-b");
    await openBreaker("tenant-c");
    expect((await cli("close", "transfer", "--tenant", "tenant-b")).code).not.toBe(0); // no --reason
    const closed = await cli("close", "transfer", "--tenant", "tenant-b", "--reason", "bank confirmed the fix", "--by", "ops-test");
    expect(closed.code).toBe(0);
    const rows = (await pool.query("SELECT tenant_id, state FROM breakers ORDER BY tenant_id")).rows;
    expect(rows).toEqual([
      { tenant_id: "tenant-b", state: "closed" },
      { tenant_id: "tenant-c", state: "open" }, // the other bank's breaker is untouched
    ]);
    expect((await pool.query("SELECT tenant_id, reason, worker_id, note, job_id FROM breaker_events")).rows).toEqual([
      { tenant_id: "tenant-b", reason: "operator", worker_id: "ops-test", note: "bank confirmed the fix", job_id: null },
    ]);
    expect((await cli("close", "member-lookup", "--tenant", "tenant-b", "--reason", "x")).code).toBe(1);
  }, 60_000);
});
