-- ============================================================================
-- Migration 100: A deleted organization accepts no new rows (1.9)
--
-- A deleted organization (deleted_at, migration 098) keeps its row until the
-- purge worker removes it, so the foreign keys still accept members,
-- projects, keys and the rest for it: an extension adding a member (SCIM),
-- an invitation accepted, a project created or restored by someone who passed
-- the membership check just before the delete committed. The member would
-- bring the organization back to life.
--
-- One trigger function checks every such write against the organization row
-- with FOR SHARE, which waits for a delete in progress (it updates the row)
-- and then sees it deleted: the race with the delete is closed too. The error
-- is a foreign key violation, like for an organization that does not exist.
-- Attached to the tables written by people and extensions; the ingestion
-- tables (logs, spans, metrics, traces, errors) are not slowed down: keys and
-- tokens are deleted with the organization and the purge removes the rest.
-- ============================================================================

SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION refuse_deleted_organization() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  org uuid;
BEGIN
  IF TG_ARGV[0] = 'project' THEN
    SELECT organization_id INTO org FROM projects WHERE id = NEW.project_id;
  ELSE
    org := NEW.organization_id;
  END IF;
  IF org IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM organizations WHERE id = org AND deleted_at IS NULL FOR SHARE;
  -- A missing organization is left to the foreign key.
  IF NOT FOUND AND EXISTS (SELECT 1 FROM organizations WHERE id = org) THEN
    RAISE EXCEPTION 'Organization not found'
      USING ERRCODE = 'foreign_key_violation', DETAIL = format('organization %s is deleted', org);
  END IF;
  RETURN NEW;
END
$$;

-- Projects: a new one, one restored, or one moved into the organization.
DROP TRIGGER IF EXISTS refuse_deleted_organization ON projects;
CREATE TRIGGER refuse_deleted_organization
  BEFORE INSERT ON projects
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_organization('organization');
DROP TRIGGER IF EXISTS refuse_deleted_organization_update ON projects;
CREATE TRIGGER refuse_deleted_organization_update
  BEFORE UPDATE OF deleted_at, organization_id ON projects
  FOR EACH ROW
  WHEN (NEW.deleted_at IS NULL AND (OLD.deleted_at IS NOT NULL OR NEW.organization_id IS DISTINCT FROM OLD.organization_id))
  EXECUTE FUNCTION refuse_deleted_organization('organization');

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'organization_members', 'organization_invitations', 'access_tokens', 'organization_entitlements',
    'alert_rules', 'sigma_rules', 'notification_channels', 'monitors', 'custom_dashboards', 'saved_searches',
    'log_pipelines', 'status_incidents', 'scheduled_maintenances', 'pii_masking_rules', 'identifier_patterns',
    'detection_pack_activations', 'digest_configs', 'status_page_subscribers', 'sourcemaps'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS refuse_deleted_organization ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER refuse_deleted_organization BEFORE INSERT OR UPDATE OF organization_id ON %I '
      'FOR EACH ROW EXECUTE FUNCTION refuse_deleted_organization(''organization'')', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['api_keys', 'receivers'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS refuse_deleted_organization ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER refuse_deleted_organization BEFORE INSERT OR UPDATE OF project_id ON %I '
      'FOR EACH ROW EXECUTE FUNCTION refuse_deleted_organization(''project'')', t);
  END LOOP;
END
$$;

SET LOCAL lock_timeout TO DEFAULT;
