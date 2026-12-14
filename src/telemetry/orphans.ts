// Orphan spans and the one window that may explain them (docs/history/plans/step-13c.md section 2; step-13.md "Reviewer
// decisions on 13b", decision 2 as corrected; D68's limit; generalized in Step 17b, D92). Pure functions, no
// OpenTelemetry.
//
// A holder span (job.attempt, commit.verify, job.reconcile) is emitted by whoever CLOSED its row, after the closing
// write; its children (dequeue, browser, steps, intent, lookups, complete) are exported while it runs (D68). So the
// worker that closed the row, killed within the export window (~500 ms) right AFTER its closing write, loses the
// holder, and the already-exported children have no parent: orphans. That window is the ONLY allowed source. An
// orphan is explained when its missing parent is the deterministic id of a row that
//   - belongs to the orphan's trace (attemptSpanId / phaseSpanId of trace_id and the row's fencing token),
//   - is ended,
//   - was held by the worker that emitted the orphan (service.instance.id = the row's worker_id),
//   - and was closed by a write whose worker emits the holder (emitterOf):
//       * the holder's own closing write (T4/T5, T7/T8/R2): the holder emits its own span;
//       * a recovery that closed it `crashed` (T6.x, R1, R3): the RECOVERING worker synthesizes the holder right after
//         its transaction (recordRecoverySpans / recordReconcileClaimSpans), and is named in the row's `error` by the
//         recovery itself (recover.ts, reconcile.ts). A `crashed` row that names no recoverer is unexplained;
//       * never `lease_lost` (MARK_LEASE_LOST_SQL lets a worker close its own row first; then nobody emits the holder --
//         a different gap, so it must surface), `illegal_transition` (a bug) or `handed_off` (the reverify command).
// Anything else is unexplained. Chaos (scripts/chaos.ts) adds the timing: a kill of THAT emitting worker inside the
// window after that write (scripts/lib/jaeger.ts).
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
  /** The row's `error` text: a recovery that closed it `crashed` names itself there. Absent: not read. */
  error?: string | null;
}

/** The worker that must emit a row's holder span, and the write after which it does (D92). */
export interface HolderEmitter {
  /** "holder": the row's own closing write; "recovery": a recovery closed it `crashed` and synthesizes the holder. */
  by: "holder" | "recovery";
  workerId: string;
  /** The write's time: the row's ended_at (database clock), set in that write's own transaction. */
  at: Date;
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
  /** Who should have emitted the missing holder, and after which write: chaos looks for that worker's kill. */
  emitter: HolderEmitter;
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
  attempts: ReadonlyArray<{ job_id: string; fencing_token: number | string; worker_id: string; ended_at: unknown; outcome: string | null; error?: string | null }>,
  phases: ReadonlyArray<{ job_id: string; fencing_token: number | string; worker_id: string; ended_at: unknown; decision: string | null; error?: string | null }>,
): HolderRow[] {
  const traceOf = new Map(jobs.map((j) => [j.id, j.trace_id]));
  const out: HolderRow[] = [];
  const errorOf = (e: string | null | undefined) => (e === undefined ? {} : { error: e });
  for (const a of attempts) {
    const traceId = traceOf.get(a.job_id);
    if (traceId) out.push({ kind: "attempt", jobId: a.job_id, traceId, fencingToken: Number(a.fencing_token), workerId: a.worker_id, endedAt: toDate(a.ended_at), closing: a.outcome, ...errorOf(a.error) });
  }
  for (const p of phases) {
    const traceId = traceOf.get(p.job_id);
    if (traceId) out.push({ kind: "phase", jobId: p.job_id, traceId, fencingToken: Number(p.fencing_token), workerId: p.worker_id, endedAt: toDate(p.ended_at), closing: p.decision, ...errorOf(p.error) });
  }
  return out;
}

/**
 * The recovering worker a `crashed` row's `error` names, as the recovery wrote it: `... recovered by <id> (<T6.x>
 * <kind>)` (recover.ts, T6.x), `... re-claimed by <id>` (reconcile.ts, R1) or `... (R3, <id>)` (reconcile.ts, the
 * pass's abandon). Null: no such text.
 */
export function recovererOf(error: string | null | undefined): string | null {
  if (!error) return null;
  const m = /\brecovered by (\S+) \(/.exec(error) ?? /\bre-claimed by (\S+)$/.exec(error) ?? /\(R3, ([^\s)]+)\)/.exec(error);
  return m ? m[1]! : null;
}

/** Who must emit the row's holder span, after which write (see the header); null: nobody will, so nothing excuses it. */
export function emitterOf(row: Pick<HolderRow, "kind" | "workerId" | "endedAt" | "closing" | "error">): HolderEmitter | null {
  if (row.endedAt === null) return null;
  if (closedByHolder(row)) return { by: "holder", workerId: row.workerId, at: row.endedAt };
  if (row.closing !== "crashed") return null;
  const recoverer = recovererOf(row.error);
  return recoverer ? { by: "recovery", workerId: recoverer, at: row.endedAt } : null;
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

/** Each orphan, explained by the export window of the worker that should have emitted its parent (see the header) or not, with the reason. */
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
    else {
      const emitter = emitterOf(row);
      if (emitter) explained.push({ orphan, row, emitter });
      else if (row.closing === "crashed") unexplained.push({ orphan, why: `${what} was closed crashed by a recovery that names no recoverer` });
      else unexplained.push({ orphan, why: `${what} was not closed by its holder (${row.closing ?? "no outcome"})` });
    }
  }
  return { explained, unexplained };
}
