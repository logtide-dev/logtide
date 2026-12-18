-- ============================================================================
-- Migration 094: Hourly span totals (1.9)
--
-- Span analytics over more than 6 hours read one row per project, hour,
-- service, operation, kind, status and latency bucket instead of every span.
-- The worker fills the tables in the background, newest hours first; until an
-- hour is built it is read from the spans. How they are kept right is written
-- in packages/reservoir/src/engines/timescale/span-totals.ts, whose standalone
-- schema must match this one. Additive and idempotent, spans is not touched.
--
-- The purge of a project removes its totals through the storage engine, as it
-- does its spans. Deleting an organization removes the spans by cascade, hence
-- the same cascade here: service and operation names must not outlive it.
-- ============================================================================

CREATE TABLE IF NOT EXISTS span_totals (
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  hour TIMESTAMPTZ NOT NULL,          -- UTC hour of the span time
  service_name TEXT NOT NULL,
  operation_name TEXT,                -- NULL: the row of all operations together
  kind TEXT,
  status_code TEXT,                   -- as stored, NULL when the span had none
  root BOOLEAN NOT NULL,
  -- Index in LATENCY_HISTOGRAM_BOUNDS_MS: with other bounds the totals must be built again.
  lb SMALLINT NOT NULL,
  n INTEGER NOT NULL,                 -- stored spans
  w DOUBLE PRECISION NOT NULL,        -- sum of the sample weights
  wd DOUBLE PRECISION NOT NULL,       -- sum of weight * duration_ms
  mw DOUBLE PRECISION NOT NULL,       -- largest weight
  qs INTEGER[] NOT NULL,              -- duration quanta, ascending
  ns INTEGER[] NOT NULL               -- stored spans of each quantum
);

CREATE INDEX IF NOT EXISTS idx_span_totals_project_hour ON span_totals (project_id, hour);
CREATE INDEX IF NOT EXISTS idx_span_totals_all_operations
  ON span_totals (project_id, hour) WHERE operation_name IS NULL;
CREATE INDEX IF NOT EXISTS idx_span_totals_hour ON span_totals (hour);

-- The hours that are built, for all projects at once.
CREATE TABLE IF NOT EXISTS span_totals_hours (
  hour TIMESTAMPTZ PRIMARY KEY,
  chunk TEXT NOT NULL,                            -- the chunk of spans it was built from
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()   -- last compared with the spans
);

-- Spans and quanta of a project in an hour: tells whether the totals save a read anything.
CREATE TABLE IF NOT EXISTS span_totals_volume (
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  hour TIMESTAMPTZ NOT NULL,
  spans BIGINT NOT NULL,
  quanta BIGINT NOT NULL,
  PRIMARY KEY (project_id, hour)
);

-- Hours whose spans changed: read from the spans until they are built again.
-- Append only (no unique key), so that inserts of spans never wait for each other.
CREATE TABLE IF NOT EXISTS span_totals_changes (
  project_id UUID NOT NULL,
  hour TIMESTAMPTZ NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_span_totals_changes ON span_totals_changes (hour, project_id);

-- One row. Without a recent refresh, or after a write by a process with the
-- totals switched off, no hour is trusted.
CREATE TABLE IF NOT EXISTS span_totals_state (
  only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
  refreshed_at TIMESTAMPTZ,
  unmarked_at TIMESTAMPTZ
);

INSERT INTO span_totals_state DEFAULT VALUES ON CONFLICT DO NOTHING;
