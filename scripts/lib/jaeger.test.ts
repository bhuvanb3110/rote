// scripts/lib/jaeger.ts: Jaeger's trace JSON read back, the kill-window check with the clock offset, and the orphan
// measurement chaos runs (docs/plans/step-13c.md sections 4 and 6; D71).
import { describe, expect, it } from "vitest";
import { attemptSpanId, phaseSpanId } from "../../src/telemetry/jobTrace.js";
import { clockOffset, countLogLinesAfter, killInWindow, measureOrphans, parseJaegerTraces, type KillEventLike } from "./jaeger.js";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const ROOT = "b7ad6b7169203331";
const A = "worker-host-a-1-77";
const B = "worker-host-b-1-12";

function raw(spans: Array<{ id: string; name: string; parent?: string; proc: string; tags?: Record<string, unknown> }>) {
  return {
    data: [
      {
        traceID: TRACE,
        spans: spans.map((s) => ({
          traceID: TRACE,
          spanID: s.id,
          operationName: s.name,
          references: s.parent ? [{ refType: "CHILD_OF", traceID: TRACE, spanID: s.parent }] : [],
          startTime: 1_765_000_000_000_000,
          duration: 1000,
          tags: Object.entries(s.tags ?? {}).map(([key, value]) => ({ key, type: typeof value === "boolean" ? "bool" : "string", value })),
          processID: s.proc,
        })),
        processes: {
          p1: { serviceName: "rote-api", tags: [] },
          p2: { serviceName: "rote-worker", tags: [{ key: "service.instance.id", type: "string", value: A }] },
          p3: { serviceName: "rote-worker", tags: [{ key: "service.instance.id", type: "string", value: B }] },
        },
      },
    ],
  };
}

describe("parseJaegerTraces", () => {
  it("reads ids, the CHILD_OF parent, the process's service.instance.id and the span's tags", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(
      raw([
        { id: ROOT, name: "job", proc: "p1" },
        { id: holder, name: "job.attempt", parent: ROOT, proc: "p2", tags: { "commit.intent": true } },
        { id: "00000000000000aa", name: "job.dequeue", parent: holder, proc: "p2" },
      ]),
    );
    expect(spans.map((s) => [s.name, s.parentSpanId, s.instanceId, s.serviceName])).toEqual([
      ["job", null, null, "rote-api"],
      ["job.attempt", ROOT, A, "rote-worker"],
      ["job.dequeue", holder, A, "rote-worker"],
    ]);
    expect(spans[1]!.attributes["commit.intent"]).toBe(true);
  });

  it("pads ids Jaeger printed without leading zeros, and ignores a FOLLOWS_FROM reference", () => {
    const [s] = parseJaegerTraces({
      data: [{ spans: [{ traceID: "1c80319c", spanID: "aa", operationName: "x", references: [{ refType: "FOLLOWS_FROM", traceID: "1c80319c", spanID: "bb" }] }], processes: {} }],
    });
    expect(s).toMatchObject({ traceId: "0".repeat(24) + "1c80319c", spanId: "00000000000000aa", parentSpanId: null, instanceId: null });
  });

  it("an answer without data is no spans", () => {
    expect(parseJaegerTraces({ data: null, errors: [{ code: 404, msg: "trace not found" }] })).toEqual([]);
    expect(parseJaegerTraces(null)).toEqual([]);
  });
});

describe("clockOffset", () => {
  it("takes the sample with the shortest round trip; half of it is the error", () => {
    expect(
      clockOffset([
        { hostBeforeMs: 1000, dbMs: 1700, hostAfterMs: 1400 },
        { hostBeforeMs: 2000, dbMs: 2510, hostAfterMs: 2020 },
      ]),
    ).toEqual({ offsetMs: 500, errorMs: 10 });
  });
  it("refuses no samples", () => {
    expect(() => clockOffset([])).toThrow(/no samples/);
  });
});

describe("killInWindow", () => {
  const hosts = new Map([
    [1, "worker-host-a"],
    [2, "worker-host-b"],
  ]);
  const ended = new Date("2026-12-09T10:00:10.000Z"); // database clock
  const kill = (replica: number, issued: string, returned: string): KillEventLike => ({ kind: "kill", replica, container: `rote-worker-${replica}`, issuedAt: issued, returnedAt: returned });

  it("finds the kill of the row's worker's replica inside [ended_at, ended_at + window], on the host clock", () => {
    // The database is 2 s ahead: ended_at 10:00:10 db = 10:00:08 host.
    const e = kill(1, "2026-12-09T10:00:08.300Z", "2026-12-09T10:00:09.100Z");
    expect(killInWindow({ workerId: A, endedAt: ended }, [e], hosts, { offsetMs: 2000, windowMs: 3000 })).toBe(e);
    // Without the offset the same kill is 1.7 s before ended_at: outside.
    expect(killInWindow({ workerId: A, endedAt: ended }, [e], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
  });

  it("a kill of another replica, or one too late, or one before the close, does not count", () => {
    const row = { workerId: A, endedAt: ended };
    expect(killInWindow(row, [kill(2, "2026-12-09T10:00:10.100Z", "2026-12-09T10:00:10.900Z")], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
    expect(killInWindow(row, [kill(1, "2026-12-09T10:00:13.500Z", "2026-12-09T10:00:14.000Z")], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
    expect(killInWindow(row, [kill(1, "2026-12-09T10:00:08.000Z", "2026-12-09T10:00:09.900Z")], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
    // The tolerance (the offset's error bound) widens both ends.
    expect(killInWindow(row, [kill(1, "2026-12-09T10:00:08.000Z", "2026-12-09T10:00:09.900Z")], hosts, { offsetMs: 0, windowMs: 3000, toleranceMs: 150 })).not.toBeNull();
  });

  it("an event without issuedAt / returnedAt (a pre-13c run), a pause, or an open row never counts", () => {
    const row = { workerId: A, endedAt: ended };
    expect(killInWindow(row, [{ kind: "kill", replica: 1 }], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
    expect(killInWindow(row, [{ kind: "pause", replica: 1, issuedAt: "2026-12-09T10:00:10.100Z", returnedAt: "2026-12-09T10:00:10.200Z" }], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
    expect(killInWindow({ workerId: A, endedAt: null }, [kill(1, "2026-12-09T10:00:10.100Z", "2026-12-09T10:00:10.200Z")], hosts, { offsetMs: 0, windowMs: 3000 })).toBeNull();
  });
});

describe("measureOrphans", () => {
  const hosts = new Map([
    [1, "worker-host-a"],
    [2, "worker-host-b"],
  ]);
  const job = { id: "j1", trace_id: TRACE, root_span_id: ROOT };
  const attempt = (o: Partial<{ fencing_token: number; worker_id: string; ended_at: string | null; outcome: string | null }>) => ({
    job_id: "j1",
    fencing_token: 1,
    worker_id: A,
    ended_at: "2026-12-09T10:00:10.000Z",
    outcome: "success",
    ...o,
  });
  const base = { jobs: [job], phases: [], hostnameOfReplica: hosts, offsetMs: 0, toleranceMs: 0, windowMs: 3000 };
  const killA = { kind: "kill", replica: 1, container: "rote-worker-1", issuedAt: "2026-12-09T10:00:10.200Z", returnedAt: "2026-12-09T10:00:11.000Z" };

  it("a complete trace: no orphans, measured, no problem", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(
      raw([
        { id: ROOT, name: "job", proc: "p1" },
        { id: holder, name: "job.attempt", parent: ROOT, proc: "p2" },
        { id: "00000000000000aa", name: "job.dequeue", parent: holder, proc: "p2" },
      ]),
    );
    const r = measureOrphans({ ...base, attempts: [attempt({})], spansByJob: new Map([["j1", spans]]), events: [] });
    expect(r).toMatchObject({ measured: true, jobs: 1, spans: 3, count: 0, explained: 0, unexplained: 0, tracesMissing: [], rootsMissing: [], problems: [] });
  });

  it("the after-complete window: the holder is missing, the row was closed by A, A was killed in the window -> explained", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(
      raw([
        { id: ROOT, name: "job", proc: "p1" },
        { id: "00000000000000aa", name: "job.dequeue", parent: holder, proc: "p2" },
        { id: "00000000000000ab", name: "job.complete", parent: holder, proc: "p2" },
      ]),
    );
    const r = measureOrphans({ ...base, attempts: [attempt({})], spansByJob: new Map([["j1", spans]]), events: [killA] });
    expect(r).toMatchObject({ count: 2, explained: 2, unexplained: 0, orphanJobs: ["j1"], problems: [] });
    expect(r.findings[0]!.explanation).toMatch(/after-complete window: attempt token 1 of worker-host-a-1-77, closed success .* killed by the kill of rote-worker-1/);
  });

  it("the same orphans with no kill in the window are unexplained, and fail", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(raw([{ id: ROOT, name: "job", proc: "p1" }, { id: "00000000000000aa", name: "job.dequeue", parent: holder, proc: "p2" }]));
    const r = measureOrphans({ ...base, attempts: [attempt({})], spansByJob: new Map([["j1", spans]]), events: [] });
    expect(r).toMatchObject({ count: 1, explained: 0, unexplained: 1 });
    expect(r.findings[0]!.explanation).toMatch(/no kill of that worker's replica/);
    expect(r.problems).toEqual(["1 unexplained orphan span(s) (jobs j1)"]);
  });

  it("an orphan under a row the holder did not close (lease_lost), or held by another worker, is unexplained even with a kill", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(raw([{ id: ROOT, name: "job", proc: "p1" }, { id: "00000000000000aa", name: "job.dequeue", parent: holder, proc: "p2" }]));
    const lost = measureOrphans({ ...base, attempts: [attempt({ outcome: "lease_lost" })], spansByJob: new Map([["j1", spans]]), events: [killA] });
    expect(lost.findings[0]).toMatchObject({ explained: false, explanation: "attempt token 1 was not closed by its holder (lease_lost)" });
    const other = measureOrphans({ ...base, attempts: [attempt({ worker_id: B })], spansByJob: new Map([["j1", spans]]), events: [killA] });
    expect(other.findings[0]!.explanation).toMatch(/held by worker-host-b-1-12, the orphan came from worker-host-a-1-77/);
  });

  it("a phase holder: explained the same way", () => {
    const holder = phaseSpanId(TRACE, 2);
    const spans = parseJaegerTraces(raw([{ id: ROOT, name: "job", proc: "p1" }, { id: "00000000000000ac", name: "bank.lookup", parent: holder, proc: "p2" }]));
    const r = measureOrphans({
      ...base,
      attempts: [attempt({ outcome: "crashed" })],
      phases: [{ job_id: "j1", fencing_token: "2", worker_id: A, ended_at: "2026-12-09T10:00:10.000Z", decision: "already_done" }],
      spansByJob: new Map([["j1", spans]]),
      events: [killA],
    });
    expect(r).toMatchObject({ explained: 1, unexplained: 0 });
  });

  it("a missing root shows up (rootsMissing) and its children are unexplained; a missing trace fails", () => {
    const holder = attemptSpanId(TRACE, 1);
    const spans = parseJaegerTraces(raw([{ id: holder, name: "job.attempt", parent: ROOT, proc: "p2" }]));
    const r = measureOrphans({ ...base, attempts: [attempt({})], spansByJob: new Map([["j1", spans]]), events: [killA] });
    expect(r.rootsMissing).toEqual(["j1"]);
    expect(r.findings[0]).toMatchObject({ explained: false, explanation: "its missing parent is no attempt's or phase's holder id" });
    const none = measureOrphans({ ...base, attempts: [attempt({})], spansByJob: new Map(), events: [] });
    expect(none.tracesMissing).toEqual(["j1"]);
    expect(none.problems).toEqual(["1 job(s) with no trace in Jaeger (j1)"]);
  });
});

describe("countLogLinesAfter", () => {
  it("counts matching lines whose compose timestamp (nanoseconds) is at or after the moment", () => {
    const logs = [
      "worker-1  | 2026-12-09T10:00:00.999999999Z {\"msg\":\"telemetry: degraded\"}",
      "worker-2  | 2026-12-09T10:00:01.000000001Z {\"msg\":\"telemetry: degraded\"}",
      "api-1  | 2026-12-09T10:00:05.5Z {\"msg\":\"telemetry: degraded\"}",
      "worker-1  | 2026-12-09T10:00:06.000000000Z {\"msg\":\"job done\"}",
    ].join("\n");
    expect(countLogLinesAfter(logs, /telemetry: degraded/, Date.parse("2026-12-09T10:00:01.000Z"))).toBe(2);
  });
});
