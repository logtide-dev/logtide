-- ============================================================================
-- Migration 112: preferences of the account, time zone of digests (1.10)
--
-- How a person wants to see times, on every computer they sign in from. NULL
-- means never chosen: the browser's own setting applies, and is copied here the
-- first time. time_zone is an IANA name, 'UTC' or 'browser'.
--
-- A digest is scheduled and split into days in its own zone. The ones that
-- exist stay on UTC until someone changes them.
-- ============================================================================

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS time_zone TEXT,
  ADD COLUMN IF NOT EXISTS hour12 BOOLEAN,
  ADD COLUMN IF NOT EXISTS theme TEXT CHECK (theme IN ('light', 'dark', 'system'));

ALTER TABLE digest_configs
  ADD COLUMN IF NOT EXISTS time_zone TEXT NOT NULL DEFAULT 'UTC';

-- ============================================================================
-- Late points in the hourly views of metrics and spans
--
-- Days of a time zone are added up from the hourly views, UTC days come from
-- the daily ones. The hourly refresh reached back 3 hours (migration 076) and
-- the daily one 3 days, so a point arriving 5 hours late was counted for a UTC
-- reader and not for one in Rome. Both now cover at least the last 3 days (the
-- daily one needs a day more, it only refreshes whole days).
--
-- A refresh recomputes only the buckets that received rows since the last one:
-- with data arriving on time it does the same work as before; late data now
-- costs the recomputation of its hours.
-- ============================================================================

DO $$
DECLARE
  agg record;
BEGIN
  FOR agg IN
    SELECT * FROM (VALUES
      ('metrics_hourly_stats', INTERVAL '3 days', INTERVAL '10 minutes', INTERVAL '10 minutes'),
      ('spans_hourly_stats',   INTERVAL '3 days', INTERVAL '10 minutes', INTERVAL '10 minutes'),
      ('metrics_daily_stats',  INTERVAL '4 days', INTERVAL '1 hour',     INTERVAL '1 hour'),
      ('spans_daily_stats',    INTERVAL '4 days', INTERVAL '1 hour',     INTERVAL '1 hour')
    ) AS t(name, start_offset, end_offset, schedule_interval)
  LOOP
    -- Skip aggregates an older or partial install does not have.
    IF NOT EXISTS (
      SELECT 1 FROM timescaledb_information.continuous_aggregates
      WHERE view_name = agg.name AND view_schema = current_schema()
    ) THEN
      CONTINUE;
    END IF;

    PERFORM remove_continuous_aggregate_policy(agg.name::regclass, if_exists => TRUE);
    PERFORM add_continuous_aggregate_policy(agg.name::regclass,
      start_offset => agg.start_offset,
      end_offset => agg.end_offset,
      schedule_interval => agg.schedule_interval);
  END LOOP;
END $$;
