// Reading a chaos run's traces back from Jaeger, and measuring their orphan spans (docs/history/plans/step-13c.md section 4;
// step-13.md "Reviewer decisions on 13b", decision 2 as corrected; D71). Pure except `fetchJaegerTrace`.
//
// Jaeger's query API (`GET /api/traces/<trace id>`, the one its UI reads) returns
//   { data: [ { traceID, spans: [ { traceID, spanID, operationName, references: [{ refType, traceID, spanID }],
//                                    startTime (µs), duration (µs), tags: [{ key, type, value }], processID } ],
//               processes: { p1: { serviceName, tags: [...] } } } ] }
// The OTLP resource's attributes are the process tags, so `service.instance.id` (the worker id) is there.
//
// An orphan (a span whose parent is not in its trace) counts as EXPLAINED only when both hold (D71, D92):
//   1. the rule of src/telemetry/orphans.ts: its missing parent is the holder id of a row that the same worker held,
//      closed by a write whose worker emits that holder: the holder's own closing write (the after-complete window
//      of D68), or a recovery's `crashed` write (the recovering worker synthesizes it);
//   2. the timing: a `kill` of THAT emitting worker's replica overlaps [the write's time (the row's ended_at),
//      + window], moved to the host clock by the database clock offset measured at the start of the run.
// Anything else is unexplained, and an unexplained orphan, or a job whose trace Jaeger does not have, fails the run.
import { explainOrphans, findOrphans, holderRowsFrom, type HolderRow, type TraceSpanLike } from "../../src/telemetry/index.js";

/** A span as read back from Jaeger. */
export interface JaegerSpan extends TraceSpanLike {
  serviceName: string | null;
  startUs: number;
  durationUs: number;
  /** The span's own attributes (tags), by key. */
  attributes: Record<string, unknown>;
}

interface RawTag {
  key: string;
  value: unknown;
}
interface RawSpan {
  traceID: string;
  spanID: string;
  operationName: string;
  references?: Array<{ refType: string; traceID: string; spanID: string }> | null;
  startTime?: number;
  duration?: number;
  tags?: RawTag[] | null;
  processID?: string;
}
interface RawTrace {
  traceID?: string;
  spans?: RawSpan[] | null;
  processes?: Record<string, { serviceName?: string; tags?: RawTag[] | null }> | null;
}

/** Jaeger prints ids without leading zeros when the high bits are zero; the repo's ids are fixed-width hex. */
const traceHex = (id: string) => id.toLowerCase().padStart(32, "0");
const spanHex = (id: string) => id.toLowerCase().padStart(16, "0");

const tagsOf = (tags: RawTag[] | null | undefined): Record<string, unknown> => Object.fromEntries((tags ?? []).map((t) => [t.key, t.value]));

/** Every span of a `GET /api/traces/<id>` (or `/api/traces?...`) answer. */
export function parseJaegerTraces(body: unknown): JaegerSpan[] {
  const data = (body as { data?: RawTrace[] | null } | null)?.data ?? [];
  const out: JaegerSpan[] = [];
  for (const trace of data) {
    const processes = trace.processes ?? {};
    for (const s of trace.spans ?? []) {
      const traceId = traceHex(s.traceID);
      // The parent: the CHILD_OF reference in the same trace (a FOLLOWS_FROM or another trace's span is a link).
      const parent = (s.references ?? []).find((r) => r.refType === "CHILD_OF" && traceHex(r.traceID) === traceId);
      const process = s.processID ? processes[s.processID] : undefined;
      const resource = tagsOf(process?.tags);
      const instance = resource["service.instance.id"];
      out.push({
        traceId,
        spanId: spanHex(s.spanID),
        parentSpanId: parent ? spanHex(parent.spanID) : null,
        name: s.operationName,
        instanceId: typeof instance === "string" ? instance : null,
        serviceName: process?.serviceName ?? null,
        startUs: s.startTime ?? 0,
        durationUs: s.duration ?? 0,
        attributes: tagsOf(s.tags),
      });
    }
  }
  return out;
}

/** One trace from Jaeger's query API; null when Jaeger does not have it (404, or an empty `data`). */
export async function fetchJaegerTrace(baseUrl: string, traceId: string): Promise<{ spans: JaegerSpan[]; raw: unknown } | null> {
  const res = await fetch(`${baseUrl}/api/traces/${traceId}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET /api/traces/${traceId} -> HTTP ${res.status}`);
  const raw = (await res.json()) as unknown;
  const spans = parseJaegerTraces(raw);
  return spans.length === 0 ? null : { spans, raw };
}

/** A chaos kill event as events.jsonl records it (issuedAt / returnedAt from Step 13c on). */
export interface KillEventLike {
  kind: string;
  replica?: number;
  container?: string;
  tMs?: number | null;
  issuedAt?: string;
  returnedAt?: string;
}

/**
 * The database clock minus the host clock, from `SELECT clock_timestamp()` samples taken between two host readings.
 * The sample with the shortest round trip wins; its half round trip is the error bound.
 */
export function clockOffset(samples: ReadonlyArray<{ hostBeforeMs: number; dbMs: number; hostAfterMs: number }>): { offsetMs: number; errorMs: number } {
  if (samples.length === 0) throw new Error("clockOffset: no samples");
  const best = [...samples].sort((a, b) => a.hostAfterMs - a.hostBeforeMs - (b.hostAfterMs - b.hostBeforeMs))[0]!;
  return { offsetMs: best.dbMs - (best.hostBeforeMs + best.hostAfterMs) / 2, errorMs: Math.ceil((best.hostAfterMs - best.hostBeforeMs) / 2) };
}

/**
 * The kill that explains an orphan: a `kill` of the replica whose hostname prefixes `row.workerId` (the worker that
 * should have emitted the holder), with [issuedAt, returnedAt] overlapping [endedAt, endedAt + windowMs] on the host
 * clock (`endedAt`: the write after which it emits). `offsetMs` is database − host; `toleranceMs` widens both ends (the
 * offset's error bound). Null: no such kill.
 */
export function killInWindow(
  row: Pick<HolderRow, "workerId" | "endedAt">,
  events: readonly KillEventLike[],
  hostnameOfReplica: ReadonlyMap<number, string>,
  opts: { offsetMs: number; windowMs: number; toleranceMs?: number },
): KillEventLike | null {
  if (row.endedAt === null) return null;
  const tol = opts.toleranceMs ?? 0;
  const from = row.endedAt.getTime() - opts.offsetMs - tol;
  const to = row.endedAt.getTime() - opts.offsetMs + opts.windowMs + tol;
  for (const e of events) {
    if (e.kind !== "kill" || e.replica === undefined || !e.issuedAt || !e.returnedAt) continue;
    const host = hostnameOfReplica.get(e.replica);
    if (!host || !row.workerId.startsWith(`${host}-`)) continue;
    const issued = Date.parse(e.issuedAt);
    const returned = Date.parse(e.returnedAt);
    if (issued <= to && returned >= from) return e;
  }
  return null;
}

/** One orphan in the report. */
export interface OrphanFinding {
  jobId: string;
  traceId: string;
  span: string;
  spanId: string;
  parentSpanId: string;
  instanceId: string | null;
  explained: boolean;
  /** The rule's verdict and the kill, or why not. */
  explanation: string;
}

export interface OrphanReport {
  measured: true;
  jobs: number;
  /** Jobs whose trace Jaeger did not have (each one fails the run). */
  tracesMissing: string[];
  /** Jobs whose trace has no root span (its children then show up as unexplained orphans). */
  rootsMissing: string[];
  spans: number;
  count: number;
  explained: number;
  unexplained: number;
  /** The jobs with at least one orphan. */
  orphanJobs: string[];
  findings: OrphanFinding[];
  /** Empty when the measurement passes. */
  problems: string[];
}

export interface OrphanInputs {
  jobs: ReadonlyArray<{ id: string; trace_id: string; root_span_id?: string | null }>;
  attempts: Parameters<typeof holderRowsFrom>[1];
  phases: Parameters<typeof holderRowsFrom>[2];
  /** Each job's spans, by job id; a job absent from the map had no trace in Jaeger. */
  spansByJob: ReadonlyMap<string, readonly TraceSpanLike[]>;
  events: readonly KillEventLike[];
  hostnameOfReplica: ReadonlyMap<number, string>;
  offsetMs: number;
  toleranceMs: number;
  windowMs: number;
}

/** The orphan measurement over a run's jobs (pure: the traces are read by the caller). */
export function measureOrphans(input: OrphanInputs): OrphanReport {
  const rows = holderRowsFrom(input.jobs, input.attempts, input.phases);
  const tracesMissing: string[] = [];
  const rootsMissing: string[] = [];
  const findings: OrphanFinding[] = [];
  let spanCount = 0;
  for (const job of input.jobs) {
    const spans = input.spansByJob.get(job.id);
    if (!spans) {
      tracesMissing.push(job.id);
      continue;
    }
    spanCount += spans.length;
    if (job.root_span_id && !spans.some((s) => s.spanId === job.root_span_id)) rootsMissing.push(job.id);
    const { explained, unexplained } = explainOrphans(findOrphans(spans), rows);
    for (const { orphan, why } of unexplained) {
      findings.push({ jobId: job.id, traceId: orphan.traceId, span: orphan.name, spanId: orphan.spanId, parentSpanId: orphan.parentSpanId, instanceId: orphan.instanceId, explained: false, explanation: why });
    }
    for (const { orphan, row, emitter } of explained) {
      const kill = killInWindow({ workerId: emitter.workerId, endedAt: emitter.at }, input.events, input.hostnameOfReplica, {
        offsetMs: input.offsetMs,
        windowMs: input.windowMs,
        toleranceMs: input.toleranceMs,
      });
      const closed = `${row.kind} token ${row.fencingToken} of ${row.workerId}, closed ${row.closing} at ${row.endedAt?.toISOString()}`;
      const rule = emitter.by === "holder" ? closed : `${closed} by the recovery of ${emitter.workerId}, which synthesizes the holder`;
      const window = emitter.by === "holder" ? "after-complete window" : "recovery window";
      findings.push({
        jobId: job.id,
        traceId: orphan.traceId,
        span: orphan.name,
        spanId: orphan.spanId,
        parentSpanId: orphan.parentSpanId,
        instanceId: orphan.instanceId,
        explained: kill !== null,
        explanation: kill
          ? `${window}: ${rule}; killed by the kill of ${kill.container ?? `replica ${kill.replica}`} issued ${kill.issuedAt}, returned ${kill.returnedAt}`
          : `the holder rule holds (${rule}) but no kill of ${emitter.workerId}'s replica overlaps [ended_at, ended_at + ${input.windowMs} ms]`,
      });
    }
  }
  const unexplained = findings.filter((f) => !f.explained);
  const problems: string[] = [];
  if (tracesMissing.length > 0) problems.push(`${tracesMissing.length} job(s) with no trace in Jaeger (${tracesMissing.join(", ")})`);
  if (unexplained.length > 0) problems.push(`${unexplained.length} unexplained orphan span(s) (jobs ${[...new Set(unexplained.map((f) => f.jobId))].join(", ")})`);
  return {
    measured: true,
    jobs: input.jobs.length,
    tracesMissing,
    rootsMissing,
    spans: spanCount,
    count: findings.length,
    explained: findings.length - unexplained.length,
    unexplained: unexplained.length,
    orphanJobs: [...new Set(findings.map((f) => f.jobId))],
    findings,
    problems,
  };
}

/** Timestamps of `docker compose logs --timestamps` lines ("<service>-<n>  | 2026-...Z <text>") after a moment. */
export function countLogLinesAfter(composeLogs: string, pattern: RegExp, afterMs: number): number {
  let n = 0;
  for (const line of composeLogs.split("\n")) {
    if (!pattern.test(line)) continue;
    // Docker prints nanoseconds; milliseconds are kept.
    const m = /\|\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z/.exec(line);
    if (m && Date.parse(`${m[1]}.${(m[2] ?? "0").slice(0, 3).padEnd(3, "0")}Z`) >= afterMs) n += 1;
  }
  return n;
}
