// THE TRACE TEST (step-13.md section 7 row 4; docs/history/plans/step-13b.md section 4; D68): one job, a crash right after
// Submit, recovery by a second worker -> ONE trace, with both workers' work, the intent, the verify (already_done)
// and the completion, every span under the right parent, and no orphan.
//
//   API        POST ?mode=async: the job.enqueue span is the trace's ROOT (its id is the row's root_span_id)
//   worker 1   runs the transfer in a real browser, writes the commit intent, clicks Submit, and DIES as the bank
//              answers (the after-submit fault). In process, a death is: its database access freezes (no heartbeat,
//              no completion, its lease expires) and every span it had not ended is dropped, as a SIGKILL drops
//              them. What it had ended counts as exported (the best case); the worst case (nothing exported) is
//              asserted too.
//   worker 2   recovers the expired commit (T6.4), emits job.attempt.recovered under the DEAD attempt's own id
//              (synthesized), verifies in the bank's history (1 match: already_done) and completes the job (T7)
//
// Every process has its own in-memory exporter (no Jaeger: that is 13c). The worker-process version of this crash is
// crashSubmit.db.test.ts (13a), whose OTLP receiver gets the same spans over the wire.
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "../queue/index.js";
import {
  attemptSpanId,
  idempotencyKeyDigest,
  OtelTelemetry,
  phaseSpanId,
  SPAN_ATTRIBUTES,
  SPAN_EVENTS,
  type SpanRecord,
  type Telemetry,
  type TelemetrySpan,
} from "../telemetry/index.js";
import { createCatalogApp } from "../catalog/http.js";
import { listenOnSafePort } from "../testing/listen.js";
import { createFaultInjector } from "./fault.js";
import { CREDENTIAL_VALUES, createWorkerTestEnv, type WorkerTestEnv } from "./testEnv.js";

const PARAMS = { memberId: "10001", toMemberId: "10002", amount: "12.34" };
const RAW_KEY = "trace-test-Idem-Key-SECRET-42";

let env: WorkerTestEnv;
let api: Server;
let apiBase: string;
const telemetries: OtelTelemetry[] = [];

function memory(serviceName: string, instanceId?: string): OtelTelemetry {
  const t = new OtelTelemetry({ serviceName, instanceId, traces: { kind: "memory" }, metrics: false, batch: { scheduledDelayMillis: 100 } });
  telemetries.push(t);
  return t;
}

beforeAll(async () => {
  env = await createWorkerTestEnv("worker_trace");
}, 60_000);
afterAll(async () => {
  for (const t of telemetries) await t.shutdown(1000);
  if (api) await new Promise<void>((resolve) => api.close(() => resolve()));
  await env?.close();
});

/** A worker's telemetry that "dies": after kill(), nothing more is recorded, and spans still open never end. */
function killable(inner: OtelTelemetry): { telemetry: Telemetry; kill(): void } {
  let dead = false;
  const noSpan: TelemetrySpan = { setAttributes() {}, addEvent() {}, end() {} };
  const telemetry: Telemetry = {
    enabled: inner.enabled,
    count: (n, l, b) => void (dead || inner.count(n, l, b)),
    observe: (n, v) => void (dead || inner.observe(n, v)),
    adjust: (n, d) => void (dead || inner.adjust(n, d)),
    startSpan: (name, options) => {
      if (dead) return noSpan;
      const span = inner.startSpan(name, options);
      return {
        setAttributes: (a) => void (dead || span.setAttributes(a)),
        addEvent: (e) => void (dead || span.addEvent(e)),
        end: (t) => void (dead || span.end(t)),
      };
    },
    metricsHandler: () => inner.metricsHandler(),
    registerGauges: (r, c) => inner.registerGauges(r, c),
    flush: (c) => inner.flush(c),
    shutdown: (c) => inner.shutdown(c),
  };
  return { telemetry, kill: () => void (dead = true) };
}

class FrozenProcessError extends Error {
  constructor() {
    super("this worker died (test): its database access is gone");
    this.name = "FrozenProcessError";
  }
}

/**
 * A pool a worker "dies" on: after freeze() every query and connect hangs (a frozen process sends nothing, so its
 * heartbeat never extends the lease); release() rejects them all, and every later call, so the dead worker unwinds
 * at the end of the test without ever writing again.
 */
function freezable(pool: Pool): { pool: Pool; freeze(): void; release(): void } {
  let state: "live" | "frozen" | "released" = "live";
  const pending: Array<(err: Error) => void> = [];
  const hang = <T>(): Promise<T> =>
    state === "released" ? Promise.reject(new FrozenProcessError()) : new Promise<T>((_resolve, reject) => void pending.push(reject));
  const proxy = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === "query") return (...args: unknown[]) => (state === "live" ? (target.query as (...a: unknown[]) => unknown)(...args) : hang());
      if (prop === "connect") return () => (state === "live" ? target.connect() : hang<PoolClient>());
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    pool: proxy,
    freeze: () => void (state = "frozen"),
    release: () => {
      state = "released";
      for (const reject of pending.splice(0)) reject(new FrozenProcessError());
    },
  };
}

function expectRedacted(spans: SpanRecord[]): void {
  for (const s of spans) {
    const allowed: readonly string[] = SPAN_ATTRIBUTES[s.name as keyof typeof SPAN_ATTRIBUTES];
    expect(allowed, `${s.name} has an allowlist`).toBeDefined();
    for (const key of Object.keys(s.attributes)) expect(allowed, `${s.name}.${key}`).toContain(key);
    for (const e of s.events) expect(SPAN_EVENTS as readonly string[]).toContain(e);
    const text = JSON.stringify({ attributes: s.attributes, events: s.events });
    for (const v of [RAW_KEY, ...CREDENTIAL_VALUES, PARAMS.amount, "http://", "localhost"]) expect(text, `${s.name} carries ${v}`).not.toContain(v);
    for (const v of Object.values(s.attributes)) expect([PARAMS.memberId, PARAMS.toMemberId], s.name).not.toContain(v);
  }
}

describe("the trace test: a crash after Submit, recovered by a second worker, is ONE trace", () => {
  it("API root; worker 1's attempt, steps and intent; worker 2's recovery, the dead attempt synthesized under its own id, the verify (already_done), the lookup and the completion; no orphan", async () => {
    await env.reset();
    const tApi = memory("rote-api");
    api = createServer(
      createCatalogApp({ queue: { pool: env.pool, artifactsDir: env.ctx.artifactsDir, statusDir: env.ctx.statusDir, overridesDir: env.ctx.overridesDir }, telemetry: tApi }),
    );
    apiBase = `http://127.0.0.1:${await listenOnSafePort(api)}`;

    // 1. Enqueue through the API: job.enqueue is the root.
    const res = await fetch(`${apiBase}/capabilities/transfer/invoke?mode=async`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": RAW_KEY },
      body: JSON.stringify({ tenant: "tenant-a", params: PARAMS }),
    });
    expect(res.status).toBe(201);
    const jobId = ((await res.json()) as { jobId: string }).jobId;
    const job = (await env.jobs()).find((j) => j.id === jobId)!;
    expect(job.root_span_id).toMatch(/^[0-9a-f]{16}$/);

    // 2. Worker 1 runs it and dies as the bank answers the Submit.
    const t1 = memory("rote-worker", "trace-w1");
    const life = killable(t1);
    const frozen = freezable(env.pool);
    let died!: () => void;
    const death = new Promise<void>((resolve) => (died = resolve));
    const fault = createFaultInjector("after-submit", {
      write: () => undefined,
      kill: () => {
        life.kill();
        frozen.freeze();
        died();
      },
    });
    const w1 = env.newWorker({ workerId: "trace-w1", pool: frozen.pool, leaseSeconds: 4, heartbeatSeconds: 1, telemetry: life.telemetry, ctx: { fault } });
    const w1Run = w1.run();
    await Promise.race([death, new Promise((_r, reject) => setTimeout(() => reject(new Error("worker 1 never reached Submit")), 60_000))]);
    const ledgerAtDeath = await env.ledger();
    expect(ledgerAtDeath.filter((r) => r.memo === job.memo_key), "the bank wrote the transfer before worker 1 died").toHaveLength(1);

    // 3. Worker 2 recovers it once the lease expires, verifies it, completes it.
    const t2 = memory("rote-worker", "trace-w2");
    const w2 = env.newWorker({ workerId: "trace-w2", leaseSeconds: 30, heartbeatSeconds: 10, telemetry: t2 });
    const w2Run = w2.run();
    const [final] = await env.waitForTerminal([jobId], 60_000);
    w2.stop();
    await w2Run;
    expect(final).toMatchObject({ state: "succeeded", outcome: "already_done", attempt: 1 });
    expect((await env.ledger()).filter((r) => r.memo === job.memo_key), "exactly one transfer: nothing was resubmitted").toHaveLength(1);

    // Worker 1 unwinds without writing anything (its database is gone).
    w1.stop();
    w1.stop();
    frozen.release();
    await w1Run.catch(() => undefined);

    // 4. One trace.
    const collect = async (t: OtelTelemetry) => {
      await t.flush(3000);
      return t.finishedSpans();
    };
    const apiSpans = await collect(tApi);
    const w1Spans = await collect(t1);
    const w2Spans = await collect(t2);
    const spans = [...apiSpans, ...w1Spans, ...w2Spans];
    const traceId = job.trace_id;
    const root = job.root_span_id!;
    const a1 = attemptSpanId(traceId, 1);
    const p2 = phaseSpanId(traceId, 2);

    for (const s of spans) expect(s.traceId, `${s.name} is in the job's trace`).toBe(traceId);
    const ids = spans.map((s) => s.spanId);
    expect(new Set(ids).size, "no span id twice").toBe(ids.length);
    const roots = spans.filter((s) => s.parentSpanId === undefined);
    expect(roots.map((s) => [s.name, s.spanId]), "one root: the API's job.enqueue").toEqual([["job.enqueue", root]]);
    for (const s of spans) if (s.parentSpanId !== undefined) expect(ids, `${s.name}'s parent is in the trace: no orphan`).toContain(s.parentSpanId);
    expectRedacted(spans);

    // The API.
    expect(apiSpans.map((s) => s.name)).toEqual(["job.enqueue"]);
    expect(apiSpans[0]!.attributes).toEqual({ job_id: jobId, tenant: "tenant-a", capability_id: "transfer", deduplicated: false });

    // Worker 1: what it ended before it died, all under its attempt's id. Its job.attempt never ended.
    const w1Names = new Set(w1Spans.map((s) => s.name));
    expect([...w1Names].sort()).toEqual(["browser.acquire", "capability.step", "commit.intent", "job.dequeue"]);
    for (const s of w1Spans) {
      expect(s.parentSpanId, `${s.name} hangs under worker 1's attempt`).toBe(a1);
      expect(s.instanceId).toBe("trace-w1");
    }
    const steps = w1Spans.filter((s) => s.name === "capability.step");
    expect(steps.map((s) => s.attributes.step_id)).toEqual(Array.from({ length: 10 }, (_, i) => `step-${String(i + 1).padStart(2, "0")}`));
    const intent = w1Spans.find((s) => s.name === "commit.intent")!;
    expect(intent.attributes).toEqual({ idempotency_key: idempotencyKeyDigest(RAW_KEY), memo_key: job.memo_key, fencing_token: 1, result: "written" });

    // Worker 2: the recovery, the dead attempt under ITS id, the verify, its lookup, the completion.
    const by = (name: string) => w2Spans.filter((s) => s.name === name);
    expect(w2Spans.map((s) => s.name).sort()).toEqual(["commit.verify", "job.attempt.recovered", "job.complete", "job.recover", "verify.lookup"]);
    for (const s of w2Spans) expect(s.instanceId).toBe("trace-w2");
    expect(by("job.recover")[0]).toMatchObject({ parentSpanId: root, attributes: { transition: "T6.4", result: "verify", worker_id: "trace-w2" } });
    const recovered = by("job.attempt.recovered")[0]!;
    expect(recovered).toMatchObject({ spanId: a1, parentSpanId: root });
    expect(recovered.attributes).toEqual({ attempt: 1, worker_id: "trace-w1", fencing_token: 1, commit_intent: true, transition: "T6.4", synthesized: true });
    // Its times are the database's (D22): from the attempt row's start to the lease expiry recovery saw. Two clocks (the
    // Docker VM's Postgres, this process), so it is checked against the intent, which lies seconds inside both ends:
    // the steps before it, a 4 s lease after it.
    expect(recovered.startMs).toBeLessThan(intent.startMs);
    expect(recovered.endMs).toBeGreaterThan(intent.endMs);
    const verify = by("commit.verify")[0]!;
    expect(verify).toMatchObject({ spanId: p2, parentSpanId: root });
    expect(verify.attributes).toEqual({ phase: "T6.4", result: "already_done", decision: "already_done", outcome: "already_done", worker_id: "trace-w2", fencing_token: 2 });
    expect(by("verify.lookup")[0]).toMatchObject({ parentSpanId: p2, attributes: { lookup_index: 1, classification: "count", count: 1 } });
    expect(by("job.complete")[0]).toMatchObject({ parentSpanId: p2, attributes: { outcome: "already_done", state: "succeeded" } });

    // The worst case: worker 1 exported nothing before it died. Still one trace, still no orphan.
    const without = [...apiSpans, ...w2Spans];
    const withoutIds = without.map((s) => s.spanId);
    for (const s of without) if (s.parentSpanId !== undefined) expect(withoutIds, `${s.name} without worker 1's spans`).toContain(s.parentSpanId);
  }, 180_000);
});
