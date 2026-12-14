// One trace per job, across attempts and workers (docs/history/plans/step-13b.md section 2, D68). Pure functions, no
// OpenTelemetry: the ids every worker that touches a job computes the same way from data it already has.
//
//   the root            jobs.root_span_id (0009): the API's job.enqueue span adopts it. NULL (a row from before 0009):
//                        13a's synthetic root, derived from trace_id (otel.ts syntheticRootSpanId).
//   a holder span       job.attempt = holderSpanId("attempt", trace_id, the attempt's fencing token);
//                        commit.verify / job.reconcile = holderSpanId("phase", trace_id, the phase's token).
//                        Children hang under that id from the start. The span itself is emitted by whoever CLOSED
//                        the row (the live holder's fenced write, or the recovery that closed it `crashed`), so a
//                        killed worker's exported children are never orphans, and fencing makes the emitter unique.
//   the client's key    commit.intent carries "sha256:" + the first 16 hex of SHA-256(Idempotency-Key), never the
//                        key (reviewer decision 3). memo_key goes in raw.
import { createHash } from "node:crypto";

/** Where a job's spans hang: its trace and its root span (null: the synthetic root, rows before 0009). */
export interface JobTrace {
  traceId: string;
  rootSpanId: string | null;
}

const SPAN_ID_RE = /^[0-9a-f]{16}$/;

/** A valid span id: 16 lower-case hex, not all zeros (the W3C invalid id). */
export function isSpanId(value: unknown): value is string {
  return typeof value === "string" && SPAN_ID_RE.test(value) && !/^0+$/.test(value);
}

function prefix16(text: string): string {
  const id = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return /^0+$/.test(id) ? "0000000000000001" : id;
}

/** The deterministic id of an attempt's or a phase's span (see the header). */
export function holderSpanId(kind: "attempt" | "phase", traceId: string, fencingToken: number): string {
  return prefix16(`rote-${kind}:${traceId}:${fencingToken}`);
}

export const attemptSpanId = (traceId: string, fencingToken: number): string => holderSpanId("attempt", traceId, fencingToken);
export const phaseSpanId = (traceId: string, fencingToken: number): string => holderSpanId("phase", traceId, fencingToken);

/** commit.intent's idempotency_key: the client's key as "sha256:" + 16 hex, never the key itself. */
export function idempotencyKeyDigest(key: string): string {
  return `sha256:${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16)}`;
}

/** A job row's trace (root_span_id absent or invalid -> null: the synthetic root). */
export function jobTraceOf(row: { trace_id: string; root_span_id?: string | null }): JobTrace {
  return { traceId: row.trace_id, rootSpanId: isSpanId(row.root_span_id) ? row.root_span_id : null };
}
