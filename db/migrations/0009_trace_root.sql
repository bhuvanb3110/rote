-- 0009_trace_root: one trace per job, rooted at the API's enqueue (docs/plans/step-13b.md section 2; step-13.md
-- reviewer decision 1; D68).
--
-- jobs.trace_id (0001) names the job's trace; root_span_id names its ROOT SPAN, the API's job.enqueue span. enqueue
-- generates it in the same INSERT as trace_id (a re-send gets the first row's), and the API's span adopts it, so the
-- row and the span agree and nothing is ever read back from telemetry (step-13.md rule 8). Every worker's spans
-- for the job hang under (trace_id, root_span_id). NULL: a row from before 0009, whose spans keep 13a's synthetic
-- parent derived from trace_id. 16 lower-case hex (a W3C span id), never all zeros (the invalid id).
ALTER TABLE jobs ADD COLUMN root_span_id text;
ALTER TABLE jobs ADD CONSTRAINT jobs_root_span_id_format
  CHECK (root_span_id IS NULL OR (root_span_id ~ '^[0-9a-f]{16}$' AND root_span_id <> '0000000000000000'));
