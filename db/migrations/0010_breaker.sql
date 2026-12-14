-- 0010_breaker: the circuit breaker's state and its transition log (Step 14, docs/plans/step-14.md section 3;
-- docs/DECISIONS.md D74-D77).
--
-- One breaker per (capability, tenant) (step-14 reviewer decision 2): each bank has its own UI, so one bank's
-- redesign must not stop every bank's transfers, and another tenant's successes must not keep resetting the count
-- of a broken one.
--
-- No code ever wrote `breakers` before this migration (the API only read it, for rote_breaker_state), and a row has no
-- tenant to key it by, so any hand-made row is dropped.
DELETE FROM breakers;

ALTER TABLE breakers
  DROP CONSTRAINT breakers_pkey,
  ADD COLUMN tenant_id         text NOT NULL REFERENCES tenants (id),
  ADD CONSTRAINT breakers_pkey PRIMARY KEY (capability_id, tenant_id),
  -- When an open breaker may let its probe through: now() + the cooldown, set when it opens (database clock, D22).
  ADD COLUMN open_until        timestamptz,
  ADD COLUMN probe_started_at  timestamptz,
  -- The rolling window of run confidences (success and business-outcome runs only), oldest first. double precision,
  -- so the pure model (src/fleet/breaker.ts) and Postgres compare the same numbers exactly.
  ADD COLUMN recent_confidence double precision[] NOT NULL DEFAULT '{}',
  -- Monotonic: every transition into `open` adds 1 (rote_breaker_opens_total reads it).
  ADD COLUMN opened_count      int NOT NULL DEFAULT 0 CHECK (opened_count >= 0),
  ADD COLUMN last_reason       text,
  ADD CONSTRAINT breakers_open_has_until      CHECK (state <> 'open' OR open_until IS NOT NULL),
  ADD CONSTRAINT breakers_probe_iff_half_open CHECK ((state = 'half_open') = (probe_job_id IS NOT NULL)),
  ADD CONSTRAINT breakers_probe_has_start     CHECK ((probe_job_id IS NULL) = (probe_started_at IS NULL)),
  ADD CONSTRAINT breakers_window_bounded      CHECK (cardinality(recent_confidence) <= 100),
  ADD CONSTRAINT breakers_window_in_range     CHECK (0 <= ALL (recent_confidence) AND 1 >= ALL (recent_confidence)),
  ADD CONSTRAINT breakers_reason_known        CHECK (last_reason IS NULL OR last_reason IN (
      'consecutive_failures', 'low_confidence', 'cooldown_elapsed', 'probe_succeeded',
      'probe_failed', 'probe_low_confidence', 'probe_lost', 'operator'));

-- One row per state change: the evidence that a breaker opened after N jobs is read from here, by a script.
CREATE TABLE breaker_events (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  capability_id        text NOT NULL,
  tenant_id            text NOT NULL REFERENCES tenants (id),
  from_state           text NOT NULL CHECK (from_state IN ('closed', 'open', 'half_open')),
  to_state             text NOT NULL CHECK (to_state   IN ('closed', 'open', 'half_open')),
  reason               text NOT NULL CHECK (reason IN (
      'consecutive_failures', 'low_confidence', 'cooldown_elapsed', 'probe_succeeded',
      'probe_failed', 'probe_low_confidence', 'probe_lost', 'operator')),
  -- The job whose completion, claim or loss caused it; NULL for an operator close.
  job_id               uuid REFERENCES jobs (id),
  -- The worker (or "operator:<who>") that wrote it.
  worker_id            text,
  consecutive_failures int  NOT NULL CHECK (consecutive_failures >= 0),
  -- computeRunConfidence over the window; NULL with fewer than min_samples runs in it.
  rolling_confidence   double precision CHECK (rolling_confidence IS NULL OR rolling_confidence BETWEEN 0 AND 1),
  -- The operator's --reason for an `operator` close (required there); NULL for every automatic transition.
  note                 text CHECK (note IS NULL OR length(note) BETWEEN 1 AND 500),
  at                   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT breaker_events_is_a_change CHECK (from_state <> to_state),
  CONSTRAINT breaker_events_operator_note CHECK ((reason = 'operator') = (note IS NOT NULL))
);
CREATE INDEX breaker_events_by_breaker ON breaker_events (capability_id, tenant_id, id);
