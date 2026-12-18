-- ============================================================================
-- Migration 093: Index for the services of a project's traces (1.9)
--
-- The service filter of the traces page reads the distinct services of one
-- project. With an index on (service_name, start_time) alone it walked the
-- traces of every project, so a small project paid for the biggest one.
-- Additive and idempotent. Writes to traces wait while it is built: about a
-- second per million traces.
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_traces_project_service
  ON traces (project_id, service_name, start_time DESC);
