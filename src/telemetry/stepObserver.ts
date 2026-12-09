// Replay's `observe` events (src/replay/types.ts ReplayObservation) -> one `capability.step` span per step, in the
// job's trace, plus rote_screenshot_retries_total from each run's total (D8 promised the metric). Step 13a's one
// span; since 13b (D68) its parent is the attempt's span (job.attempt, a deterministic id: jobTrace.ts), and the
// run's confidence (run_end) is handed to the worker for job.complete.
//
// Attributes are the allowlisted ones only (names.ts SPAN_ATTRIBUTES): the step's index and id, whether it is the
// irreversible one, the locator strategy that won, its screenshot retries and how it ended. Never a value typed,
// a URL, page text or an error message: the events carry none.
import type { ReplayObservation } from "../replay/types.js";
import type { Telemetry, TelemetrySpan } from "./types.js";

/** Where the step spans hang: the job's trace, its root, and (13b) the attempt's span. */
export interface SpanParent {
  traceId: string;
  rootSpanId?: string | null;
  parentSpanId?: string;
}

/**
 * `parent`: the job's trace id (13a: the steps hang under the job's root), or a SpanParent. `onRunEnd` gets the run's
 * confidence (replay's run_end, D65 amendment); it is called inside try/catch and never awaited.
 */
export function stepObserver(
  telemetry: Telemetry,
  parent: string | SpanParent,
  onRunEnd?: (end: { confidence?: number }) => void,
): (event: ReplayObservation) => void {
  const where: SpanParent = typeof parent === "string" ? { traceId: parent } : parent;
  const open = new Map<number, TelemetrySpan>();
  return (event) => {
    if (event.kind === "step_start") {
      open.get(event.stepIndex)?.end(event.at);
      open.set(
        event.stepIndex,
        telemetry.startSpan("capability.step", {
          traceId: where.traceId,
          rootSpanId: where.rootSpanId,
          parentSpanId: where.parentSpanId,
          startTime: event.at,
          attributes: { step_index: event.stepIndex, step_id: event.stepId, irreversible: event.irreversible },
        }),
      );
      return;
    }
    if (event.kind === "step_end") {
      const span = open.get(event.stepIndex);
      open.delete(event.stepIndex);
      if (!span) return;
      span.setAttributes({
        ...(event.locatorStrategy ? { locator_strategy: event.locatorStrategy } : {}),
        retries: event.screenshotRetries,
        ended: event.ended,
      });
      if (event.screenshotRetries > 0) span.addEvent("screenshot.retry");
      span.end(event.at);
      return;
    }
    for (const span of open.values()) span.end(event.at);
    open.clear();
    if (event.screenshotRetries > 0) telemetry.count("rote_screenshot_retries_total", undefined, event.screenshotRetries);
    try {
      onRunEnd?.({ confidence: event.confidence });
    } catch {
      // Never changes a run.
    }
  };
}
