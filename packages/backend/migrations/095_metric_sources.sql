-- ============================================================================
-- Migration 095: Metric sources (1.9)
-- Who sends which metric: one row per (project, host.name, service.name,
-- metric name) and run of points. A run ends when nothing arrives for more
-- than an hour, so a source that was silent for a while has several rows.
-- Kept in Postgres whatever the storage engine, written by the metrics ingest
-- path (in batches, in the background), read by the host, service and Sources
-- pages, which read every point of the range before.
--
-- The worker fills in the points stored before the upgrade, newest first, and
-- any time no backend wrote the table for. metric_sources_state says what the
-- table can vouch for; the rest is read from the points. Additive only.
-- ============================================================================

CREATE TABLE IF NOT EXISTS metric_sources (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- Resource attributes host.name and service.name, '' when the point has none
  host_name text NOT NULL,
  service_name text NOT NULL,
  metric_name text NOT NULL,
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL
) WITH (fillfactor = 70);

-- Not unique: overlapping rows are harmless (readers merge them).
CREATE INDEX IF NOT EXISTS idx_metric_sources_project_host
  ON metric_sources (project_id, host_name, service_name, metric_name);
-- The rows of a window, whatever the retention keeps.
CREATE INDEX IF NOT EXISTS idx_metric_sources_project_last_seen
  ON metric_sources (project_id, last_seen_at);

CREATE TABLE IF NOT EXISTS metric_sources_state (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- Storage engine the rows describe
  engine text NOT NULL,
  -- metric_sources is complete from here on; null: not started
  covered_from timestamptz,
  -- One worker at a time
  lease_until timestamptz,
  -- Last sign of life of a backend that writes the table
  heartbeat_at timestamptz
);

-- Times the table may miss (no backend wrote it, or one died with rows not
-- written yet), for every project: pages read them as before until they are
-- filled in. One row per backend start after a silence.
CREATE TABLE IF NOT EXISTS metric_source_holes (
  id bigserial PRIMARY KEY,
  hole_from timestamptz NOT NULL,
  hole_to timestamptz NOT NULL
);
