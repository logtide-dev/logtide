-- ============================================================================
-- Migration 098: Soft delete for organizations (1.9)
--
-- Deleting an organization used to delete its row and rely on cascades. Since
-- migration 051 the logs, spans and metrics of a project no longer cascade, so
-- the delete failed as soon as a project had stored logs (TimescaleDB), or left
-- every log, span and metric behind (ClickHouse, MongoDB: no foreign keys).
--
-- An organization is now marked deleted at once (deleted_at) and a worker
-- removes its data on every storage engine, then the row. The slug is renamed
-- at delete time, so the unique index on slug stays as it is.
-- Additive and idempotent.
-- ============================================================================

-- Fail fast behind a long query instead of queueing every read and write of
-- these tables behind the lock; the migration runs again at the next start.
SET LOCAL lock_timeout = '10s';

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;

-- The purge worker looks for deleted organizations every minute.
CREATE INDEX IF NOT EXISTS idx_organizations_deleted_at
  ON organizations (deleted_at)
  WHERE deleted_at IS NOT NULL;

-- spans and metrics also reference organizations, with ON DELETE CASCADE.
-- Their compressed chunks are segmented by project, so the cascade of an
-- organization delete reads every compressed batch of every organization
-- (about 0.6 s per million spans), even when the purge already removed the
-- organization's rows. The project foreign key (migration 051) stays: it is
-- checked through the segment column and implies the organization.
ALTER TABLE spans DROP CONSTRAINT IF EXISTS spans_organization_id_fkey;
ALTER TABLE metrics DROP CONSTRAINT IF EXISTS metrics_organization_id_fkey;

SET LOCAL lock_timeout TO DEFAULT;
