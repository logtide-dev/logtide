-- ============================================================================
-- Migration 091: Trace sampling rate of a project
-- trace_sample_rate is the share of traces stored at ingest, in percent
-- (0.1 to 100, up to 3 decimals). 100, the default, stores every span, so
-- existing projects keep storing what they store today.
-- Idempotent: IF NOT EXISTS, constraint dropped and re-added.
-- ============================================================================

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS trace_sample_rate NUMERIC(6, 3) NOT NULL DEFAULT 100;

ALTER TABLE projects DROP CONSTRAINT IF EXISTS chk_projects_trace_sample_rate;
ALTER TABLE projects
  ADD CONSTRAINT chk_projects_trace_sample_rate
  CHECK (trace_sample_rate BETWEEN 0.1 AND 100);
