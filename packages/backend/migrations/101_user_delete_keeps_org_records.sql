-- ============================================================================
-- Migration 101: Account delete keeps the records of other organizations (1.9)
--
-- incident_comments.user_id, incident_history.user_id and
-- organization_invitations.invited_by referenced users with ON DELETE
-- CASCADE: deleting an account deleted the user's comments and status
-- changes on incidents of organizations it did not own, and the invitations
-- it had sent for them. They belong to those organizations: they stay, with
-- the author or inviter set to null ("deleted user" in the UI). The other
-- references from users into organization data were already SET NULL
-- (migration 099 for organizations and projects); the rest cascade into
-- personal rows only (sessions, tokens, identities, notifications,
-- onboarding, the creation log). Quick: no data is rewritten.
-- ============================================================================

-- Fail fast behind a long query instead of queueing every read and write of
-- these tables behind the lock; the migration runs again at the next start.
SET LOCAL lock_timeout = '10s';

ALTER TABLE incident_comments ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE incident_comments DROP CONSTRAINT IF EXISTS incident_comments_user_id_fkey;
ALTER TABLE incident_comments ADD CONSTRAINT incident_comments_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE incident_history DROP CONSTRAINT IF EXISTS incident_history_user_id_fkey;
ALTER TABLE incident_history ADD CONSTRAINT incident_history_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE organization_invitations ALTER COLUMN invited_by DROP NOT NULL;
ALTER TABLE organization_invitations DROP CONSTRAINT IF EXISTS organization_invitations_invited_by_fkey;
ALTER TABLE organization_invitations ADD CONSTRAINT organization_invitations_invited_by_fkey
  FOREIGN KEY (invited_by) REFERENCES users(id) ON DELETE SET NULL;

SET LOCAL lock_timeout TO DEFAULT;
