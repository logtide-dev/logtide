-- ============================================================================
-- Migration 099: Account delete no longer cascades into organizations and
-- projects (1.9)
--
-- organizations.owner_id and projects.user_id referenced users with ON
-- DELETE CASCADE. Deleting an account then deleted the organizations it owned
-- and every project it had created, also in organizations of others, through
-- the cascade, which fails as soon as a project has logs (migration 051) and
-- leaves everything behind on ClickHouse and MongoDB.
--
-- The account delete now marks the organizations the user owns deleted (the
-- purge worker removes them with their data, migration 098); the rows keep
-- existing until then without their owner. A project keeps living in its
-- organization when its creator leaves. Both columns become nullable with
-- ON DELETE SET NULL. Quick: no data is rewritten.
-- ============================================================================

-- Fail fast behind a long query instead of queueing every read and write of
-- these tables behind the lock; the migration runs again at the next start.
SET LOCAL lock_timeout = '10s';

ALTER TABLE organizations ALTER COLUMN owner_id DROP NOT NULL;
ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_owner_id_fkey;
ALTER TABLE organizations ADD CONSTRAINT organizations_owner_id_fkey
  FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE projects ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_user_id_fkey;
ALTER TABLE projects ADD CONSTRAINT projects_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

SET LOCAL lock_timeout TO DEFAULT;
