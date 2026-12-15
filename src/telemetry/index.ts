// Fleet telemetry (Day 3, docs/history/plans/step-13a.md): the one seam. Everything outside src/telemetry/ imports from
// here, never from @opentelemetry/* (step-13.md section 2 rule 1).
export * from "./names.js";
export * from "./types.js";
export { createTelemetry, telemetrySettingsFromEnv, telemetryShutdownCapMs, TELEMETRY_FLUSH_CAP_MS, type TelemetrySettings } from "./config.js";
export { OtelTelemetry, syntheticRootSpanId, allowedAttributes, type SpanSink, type SpanRecord, type TraceSinkConfig, type OtelTelemetryConfig } from "./otel.js";
export { startMetricsServer, type MetricsServer } from "./metricsServer.js";
export { forwardingMetrics } from "./workerMetrics.js";
export { createGaugeReader, GAUGE_CONNECT_TIMEOUT_MS, GAUGE_READ_CAP_MS, GAUGE_STATEMENT_TIMEOUT_MS } from "./apiGauges.js";
export { stepObserver, type SpanParent } from "./stepObserver.js";
export { attemptSpanId, phaseSpanId, holderSpanId, idempotencyKeyDigest, isSpanId, jobTraceOf, type JobTrace } from "./jobTrace.js";
export {
  explainOrphans,
  findOrphans,
  holderRowsFrom,
  type ExplainedOrphan,
  type HolderRow,
  type Orphan,
  type TraceSpanLike,
  type UnexplainedOrphan,
} from "./orphans.js";
