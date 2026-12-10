// Orphan spans and the one window that may explain them (docs/plans/step-13c.md section 2; step-13.md "Reviewer
// decisions on 13b", decision 2 as corrected; D68's limit). Pure functions, no OpenTelemetry.
//
// A holder span (job.attempt, commit.verify, job.reconcile) is emitted by whoever CLOSED its row, after the closing
// write; its children (dequeue, browser, steps, intent, lookups, complete) are exported while it runs (D68). So a
// worker killed within the export window (~500 ms) right AFTER its own closing write loses the holder, and its
// already-exported children have no parent: orphans. That window is the ONLY allowed source. An orphan is explained
// when its missing parent is the deterministic id of a row that
//   - belongs to the orphan's trace (attemptSpanId / phaseSpanId of trace_id and the row's fencing token),
//   - is ended,
//   - was held by the worker that emitted the orphan (service.instance.id = the row's worker_id),
//   - and was closed by that holder's own write: not `crashed` (recovery, which emits the holder itself),
//     `lease_lost` (MARK_LEASE_LOST_SQL lets a worker close its own row first; then nobody emits the holder -- a
//     different gap, so it must surface), `illegal_transition` (a bug) or `handed_off` (the reverify command).
// Anything else is unexplained. Chaos (scripts/chaos.ts) adds the timing: a kill of that worker inside the window.
import { attemptSpanId, phaseSpanId } from "./jobTrace.js";

/** A span as the checks need it (an in-memory SpanRecord, or one read back from Jaeger). */
export interface TraceSpanLike {
  traceId: string;
  spanId: string;
  /** Absent / null: a root span. */
  parentSpanId?: string | null;
  name: string;
  /** The emitting process's service.instance.id (the worker id). */
  instanceId?: string | null;
}

/** A holder's row: a job_attempts row ("attempt"), or a job_verifications row ("phase": a verify or a reconcile). */
export interface HolderRow {
  kind: "attempt" | "phase";
  jobId: string;
  traceId: string;
  fencingToken: number;
  workerId: string;
  endedAt: Date | null;
  /** The attempt's `outcome`, or the phase's `decision`. */
  closing: string | null;
}

export interface Orphan {
  traceId: string;
  spanId: string;
  name: string;
  parentSpanId: string;
  instanceId: string | null;
}

export interface ExplainedOrphan {
  orphan: Orphan;
  row: HolderRow;
}

export interface UnexplainedOrphan {
  orphan: Orphan;
  why: string;
}

const NOT_CLOSED_BY_ATTEMPT_HOLDER: ReadonlySet<string> = new Set(["crashed", "lease_lost", "illegal_transition"]);
const NOT_CLOSED_BY_PHASE_HOLDER: ReadonlySet<string> = new Set(["crashed", "lease_lost", "illegal_transition", "handed_off"]);

/** A timestamp from Postgres (Date) or from a saved JSON file (ISO string); null stays null. */
function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === "string" && value !== "") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * The holder rows of some jobs, from `jobs`, `job_attempts` and `job_verifications` rows as Postgres returns them or
 * as chaos saves them (jobs.json, attempts.json, verifications.json). `fencing_token` is a bigint, which node-postgres
 * returns as a string. A row of a job not in `jobs` is skipped (its trace is unknown).
 */
export function holderRowsFrom(
  jobs: ReadonlyArray<{ id: string; trace_id: string }>,
  attempts: ReadonlyArray<{ job_id: string; fencing_token: number | string; worker_id: string; ended_at: unknown; outcome: string | null }>,
  phases: ReadonlyArray<{ job_id: string; fencing_token: number | string; worker_id: string; ended_at: unknown; decision: string | null }>,
): HolderRow[] {
  const traceOf = new Map(jobs.map((j) => [j.id, j.trace_id]));
  const out: HolderRow[] = [];
  for (const a of attempts) {
    const traceId = traceOf.get(a.job_id);
    if (traceId) out.push({ kind: "attempt", jobId: a.job_id, traceId, fencingToken: Number(a.fencing_token), workerId: a.worker_id, endedAt: toDate(a.ended_at), closing: a.outcome });
  }
  for (const p of phases) {
    const traceId = traceOf.get(p.job_id);
    if (traceId) out.push({ kind: "phase", jobId: p.job_id, traceId, fencingToken: Number(p.fencing_token), workerId: p.worker_id, endedAt: toDate(p.ended_at), closing: p.decision });
  }
  return out;
}

/** Did the row's own holder close it (T4/T5 for an attempt; T7/T8/R2 for a phase)? */
export function closedByHolder(row: Pick<HolderRow, "kind" | "endedAt" | "closing">): boolean {
  if (row.endedAt === null || row.closing === null) return false;
  return !(row.kind === "attempt" ? NOT_CLOSED_BY_ATTEMPT_HOLDER : NOT_CLOSED_BY_PHASE_HOLDER).has(row.closing);
}

/** The holder span id a row's children hang under (D68). */
export function holderIdOf(row: Pick<HolderRow, "kind" | "traceId" | "fencingToken">): string {
  return row.kind === "attempt" ? attemptSpanId(row.traceId, row.fencingToken) : phaseSpanId(row.traceId, row.fencingToken);
}

/**
 * Spans whose parent is not in their trace. `present` adds ids known to exist without being in `spans` (a test with
 * no API passes the job's root_span_id; chaos passes nothing, so a missing root shows up as orphans).
 */
export function findOrphans(spans: readonly TraceSpanLike[], present: Iterable<string> = []): Orphan[] {
  const known = new Map<string, Set<string>>();
  for (const s of spans) {
    let ids = known.get(s.traceId);
    if (!ids) known.set(s.traceId, (ids = new Set()));
    ids.add(s.spanId);
  }
  const extra = new Set(present);
  const orphans: Orphan[] = [];
  for (const s of spans) {
    const parent = s.parentSpanId;
    if (!parent) continue;
    if (known.get(s.traceId)?.has(parent) || extra.has(parent)) continue;
    orphans.push({ traceId: s.traceId, spanId: s.spanId, name: s.name, parentSpanId: parent, instanceId: s.instanceId ?? null });
  }
  return orphans;
}

/** Each orphan, explained by the after-complete window (see the header) or not, with the reason. */
export function explainOrphans(orphans: readonly Orphan[], rows: readonly HolderRow[]): { explained: ExplainedOrphan[]; unexplained: UnexplainedOrphan[] } {
  const byHolderId = new Map<string, HolderRow[]>();
  for (const row of rows) {
    const key = `${row.traceId}/${holderIdOf(row)}`;
    byHolderId.set(key, [...(byHolderId.get(key) ?? []), row]);
  }
  const explained: ExplainedOrphan[] = [];
  const unexplained: UnexplainedOrphan[] = [];
  for (const orphan of orphans) {
    const rowsFor = byHolderId.get(`${orphan.traceId}/${orphan.parentSpanId}`) ?? [];
    if (rowsFor.length !== 1) {
      unexplained.push({ orphan, why: rowsFor.length === 0 ? "its missing parent is no attempt's or phase's holder id" : "its missing parent matches more than one row" });
      continue;
    }
    const row = rowsFor[0]!;
    const what = `${row.kind} token ${row.fencingToken}`;
    if (row.endedAt === null) unexplained.push({ orphan, why: `${what} is still open` });
    else if (row.workerId !== orphan.instanceId) unexplained.push({ orphan, why: `${what} was held by ${row.workerId}, the orphan came from ${orphan.instanceId ?? "(no instance id)"}` });
    else if (!closedByHolder(row)) unexplained.push({ orphan, why: `${what} was not closed by its holder (${row.closing ?? "no outcome"})` });
    else explained.push({ orphan, row });
  }
  return { explained, unexplained };
}
