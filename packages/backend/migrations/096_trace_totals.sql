-- ============================================================================
-- Migration 096: Hourly trace totals (1.9)
--
-- The trace list total, facets, volume chart and stats over more than 6 hours
-- read one row per project, start hour, service, root service, root operation
-- and error instead of every trace. The worker fills the tables in the
-- background, newest hours first; until an hour is built, and while a change
-- of it waits, it is read from the traces. How they are kept right is written
-- in packages/reservoir/src/engines/timescale/trace-totals.ts, whose standalone
-- schema must match this one. Additive and idempotent; traces gets triggers
-- and no new index or column.
--
-- No foreign key to projects: a project delete must not wait for a build that
-- holds rows of it. Its traces go by cascade, the trigger marks their hours,
-- and the next build of those hours leaves no row of it behind.
-- ============================================================================

CREATE TABLE IF NOT EXISTS trace_totals (
  project_id UUID NOT NULL,
  hour TIMESTAMPTZ NOT NULL,          -- UTC hour of the trace start
  detail BOOLEAN NOT NULL,            -- FALSE: the row of all operations together
  service_name TEXT NOT NULL,
  root_service_name TEXT NOT NULL,    -- the trace's own service while the root is unknown
  root_operation_name TEXT,           -- NULL: unknown, or all operations
  error BOOLEAN NOT NULL,
  n INTEGER NOT NULL,                 -- traces
  spans BIGINT NOT NULL,              -- sum of their span counts
  ms BIGINT NOT NULL,                 -- sum of their durations
  max_ms INTEGER NOT NULL             -- longest duration
);

CREATE INDEX IF NOT EXISTS idx_trace_totals_project_hour ON trace_totals (project_id, detail, hour);

-- Hours whose traces changed: read from the traces until they are built again.
-- Append only (no unique key), so that writers of traces never wait for each other.
CREATE TABLE IF NOT EXISTS trace_totals_changes (
  project_id UUID NOT NULL,
  hour TIMESTAMPTZ NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),  -- built again once quiet, see CHANGE_QUIET_MS
  seq BIGSERIAL NOT NULL             -- which changes came before a refresh began
);

CREATE INDEX IF NOT EXISTS idx_trace_totals_changes ON trace_totals_changes (project_id, hour);

-- One row: the hours in [floor, until) are built. Its row lock is held by who builds.
CREATE TABLE IF NOT EXISTS trace_totals_state (
  only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
  floor TIMESTAMPTZ,
  until TIMESTAMPTZ,
  check_before TIMESTAMPTZ,           -- the check against the traces goes on before this hour
  checked_at TIMESTAMPTZ              -- and began then
);

INSERT INTO trace_totals_state DEFAULT VALUES ON CONFLICT DO NOTHING;

-- A trigger sees a summary before and after its change, so it knows the hour a
-- trace leaves when an earlier span arrives. Traces of an hour that cannot be
-- built yet need no change. A change that cannot be written for lack of the
-- table or of the right to it is a warning, found by the daily check; anything
-- else (a lock that times out) fails the write. A TRUNCATE that cannot forget
-- the totals fails.
CREATE OR REPLACE FUNCTION trace_totals_mark() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  closed CONSTANT TIMESTAMPTZ := date_trunc('hour', clock_timestamp() - INTERVAL '5 minutes', 'UTC');
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    UPDATE trace_totals_state SET floor = NULL, until = NULL, check_before = NULL;
    DELETE FROM trace_totals;
    RETURN NULL;
  END IF;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO trace_totals_changes (project_id, hour)
        SELECT project_id, date_trunc('hour', start_time, 'UTC') FROM new_rows WHERE start_time < closed GROUP BY 1, 2;
    ELSIF TG_OP = 'UPDATE' THEN
      INSERT INTO trace_totals_changes (project_id, hour)
        SELECT project_id, date_trunc('hour', start_time, 'UTC') FROM old_rows WHERE start_time < closed
        UNION SELECT project_id, date_trunc('hour', start_time, 'UTC') FROM new_rows WHERE start_time < closed;
    ELSE
      INSERT INTO trace_totals_changes (project_id, hour)
        SELECT project_id, date_trunc('hour', start_time, 'UTC') FROM old_rows WHERE start_time < closed GROUP BY 1, 2;
    END IF;
  EXCEPTION WHEN undefined_table OR insufficient_privilege THEN
    RAISE WARNING 'trace totals: change not recorded: %', SQLERRM;
  END;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trace_totals_insert ON traces;
CREATE TRIGGER trace_totals_insert AFTER INSERT ON traces
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION trace_totals_mark();
DROP TRIGGER IF EXISTS trace_totals_update ON traces;
CREATE TRIGGER trace_totals_update AFTER UPDATE ON traces
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION trace_totals_mark();
DROP TRIGGER IF EXISTS trace_totals_delete ON traces;
CREATE TRIGGER trace_totals_delete AFTER DELETE ON traces
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION trace_totals_mark();
DROP TRIGGER IF EXISTS trace_totals_truncate ON traces;
CREATE TRIGGER trace_totals_truncate AFTER TRUNCATE ON traces
  FOR EACH STATEMENT EXECUTE FUNCTION trace_totals_mark();
