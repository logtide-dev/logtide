-- ============================================================================
-- Migration 108: rule states, samples, versions, rule repositories,
--                compliance tags and case fields (1.10)
--
-- No rule changes behaviour: an enabled rule becomes 'production', a disabled
-- one 'off', and linked alert rules are not touched.
--
--   * sigma_rules.state replaces the on/off switch. `enabled` stays, true only
--     in production, and a trigger keeps the two in step whoever writes.
--   * test_detections: what rules in test find, 30 days. They have a table of
--     their own because the totals over detection_events are continuous
--     aggregates: their definition cannot be changed without dropping them,
--     and what they hold past the 180 days of the raw data would be lost.
--     Nothing that counts detections can reach them by mistake.
--   * sigma_rule_samples, sigma_rule_versions.
--   * sigma_repositories: git repositories, and SigmaHQ's own settings;
--     sigma_sync_runs and sigma_sync_changes: what each synchronization
--     changed; sigmahq_releases: one download per instance.
--   * sigma_rule_compliance_tags.
--   * incidents: priority, TLP and external reference, in the history too.
-- ============================================================================

-- Fail fast behind a long query instead of queueing every read and write of
-- these tables behind the lock; the migration runs again at the next start.
SET LOCAL lock_timeout = '10s';
-- The statement limit of the pool (30 s) is for requests: indexes on a large
-- detection_events take longer.
SET LOCAL statement_timeout = 0;

-- ----------------------------------------------------------------------------
-- Repositories (before the rules, which point at them)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sigma_repositories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- NULL = its rules watch every project.
  project_id UUID NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- The 'sigmahq' row, at most one per organization, holds only how SigmaHQ is
  -- updated: it is not a repository of the organization and never counts as one.
  kind TEXT NOT NULL DEFAULT 'git' CHECK (kind IN ('git', 'sigmahq')),
  name TEXT NOT NULL,
  -- HTTPS address, never with credentials in it. NULL only for SigmaHQ.
  url TEXT NULL,
  branch TEXT NULL,
  -- Folder inside the repository, '' = all of it.
  folder TEXT NOT NULL DEFAULT '',
  -- Sealed with LOGTIDE_ENCRYPTION_KEY, never stored without one.
  token TEXT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  -- 'auto': every night. 'review': changes wait for a click.
  update_mode TEXT NOT NULL DEFAULT 'auto' CHECK (update_mode IN ('auto', 'review')),
  -- State of the rules it adds.
  initial_state TEXT NOT NULL DEFAULT 'test' CHECK (initial_state IN ('draft', 'test', 'production', 'off')),
  -- Stay on this commit (or SigmaHQ release).
  pinned_commit TEXT NULL,
  -- Commit the rules are at now.
  current_commit TEXT NULL,
  last_checked_at TIMESTAMPTZ NULL,
  last_success_at TIMESTAMPTZ NULL,
  next_check_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  -- First failure in a row, and when the admins were told about it.
  failing_since TIMESTAMPTZ NULL,
  failure_notified_at TIMESTAMPTZ NULL,
  -- Set while a worker synchronizes it, so that no other one does.
  claimed_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (kind = 'sigmahq' OR (url IS NOT NULL AND url LIKE 'https://%'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sigma_repositories_git
  ON sigma_repositories (organization_id, url, COALESCE(branch, ''), folder) WHERE kind = 'git';
CREATE UNIQUE INDEX IF NOT EXISTS uq_sigma_repositories_sigmahq
  ON sigma_repositories (organization_id) WHERE kind = 'sigmahq';
CREATE INDEX IF NOT EXISTS idx_sigma_repositories_next_check
  ON sigma_repositories (next_check_at) WHERE enabled;

-- The official release packages, downloaded once per instance.
CREATE TABLE IF NOT EXISTS sigmahq_releases (
  tag TEXT PRIMARY KEY,
  published_at TIMESTAMPTZ NULL,
  downloaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sha256 TEXT NOT NULL,
  package BYTEA NOT NULL
);

-- ----------------------------------------------------------------------------
-- Rules
-- ----------------------------------------------------------------------------
ALTER TABLE sigma_rules
  ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'production'
    CHECK (state IN ('draft', 'test', 'production', 'off')),
  -- NULL = in this state since before the upgrade.
  ADD COLUMN IF NOT EXISTS state_changed_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS state_changed_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  -- State a pack rule had when its pack was switched off.
  ADD COLUMN IF NOT EXISTS state_before_pack_off TEXT NULL
    CHECK (state_before_pack_off IN ('draft', 'test', 'production', 'off')),
  -- The linked alert rule was active and is paused because the rule left production.
  ADD COLUMN IF NOT EXISTS linked_alert_paused BOOLEAN NOT NULL DEFAULT FALSE,
  -- Repository and file the rule comes from; the position tells apart the rules of one file.
  ADD COLUMN IF NOT EXISTS repository_id UUID NULL REFERENCES sigma_repositories(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS repository_path TEXT NULL,
  ADD COLUMN IF NOT EXISTS repository_position INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS repository_commit TEXT NULL,
  -- Hash of the source text last applied, for SigmaHQ rules too.
  ADD COLUMN IF NOT EXISTS source_hash TEXT NULL,
  -- The source no longer has the rule.
  ADD COLUMN IF NOT EXISTS source_removed_at TIMESTAMPTZ NULL,
  -- Minimum time between two notices of the rule; NULL = the default.
  ADD COLUMN IF NOT EXISTS notice_cooldown_seconds INTEGER NULL CHECK (notice_cooldown_seconds >= 0),
  -- Notices the cooldown held back since the last one that went out.
  ADD COLUMN IF NOT EXISTS notices_held BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_notice_held_at TIMESTAMPTZ NULL;

-- The cooldown of a synced or pack rule, like the rest of its tuning.
ALTER TABLE sigma_rule_overrides
  ADD COLUMN IF NOT EXISTS notice_cooldown_seconds INTEGER NULL CHECK (notice_cooldown_seconds >= 0);

UPDATE sigma_rules SET state = 'off' WHERE enabled = FALSE AND state = 'production';

-- `enabled` follows the state. Whoever still writes only `enabled` (a process
-- of the previous version during the upgrade, a script) moves the rule to
-- production or off, as the API does.
CREATE OR REPLACE FUNCTION sigma_rule_state_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state = 'production' AND NEW.enabled IS FALSE THEN
      NEW.state := 'off';
    END IF;
  ELSIF NEW.state IS NOT DISTINCT FROM OLD.state AND NEW.enabled IS DISTINCT FROM OLD.enabled THEN
    NEW.state := CASE WHEN NEW.enabled THEN 'production' ELSE 'off' END;
    NEW.state_changed_at := NOW();
    NEW.state_changed_by := NULL;
  END IF;
  NEW.enabled := NEW.state = 'production';
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS sigma_rule_state_sync ON sigma_rules;
CREATE TRIGGER sigma_rule_state_sync
  BEFORE INSERT OR UPDATE OF state, enabled ON sigma_rules
  FOR EACH ROW EXECUTE FUNCTION sigma_rule_state_sync();

-- What the engine loads and the plan limit counts.
CREATE INDEX IF NOT EXISTS idx_sigma_rules_running
  ON sigma_rules (organization_id) WHERE state IN ('test', 'production');
CREATE UNIQUE INDEX IF NOT EXISTS uq_sigma_rules_repository_file
  ON sigma_rules (repository_id, repository_path, repository_position)
  WHERE repository_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- Detections of rules in test
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS test_detections (
  -- When it was stored, like detection_events.
  time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- Nullable: other kinds of detections may be tested too.
  sigma_rule_id UUID NULL REFERENCES sigma_rules(id) ON DELETE CASCADE,
  log_id UUID NOT NULL,
  log_time TIMESTAMPTZ NULL,
  severity TEXT NOT NULL,
  rule_title TEXT NOT NULL,
  rule_description TEXT NULL,
  mitre_tactics TEXT[] NULL,
  mitre_techniques TEXT[] NULL,
  service VARCHAR(100) NOT NULL,
  log_level VARCHAR(20) NOT NULL,
  log_message TEXT NOT NULL,
  trace_id TEXT NULL,
  matched_fields JSONB NULL,
  category TEXT NOT NULL DEFAULT 'security',
  entities JSONB NULL,
  primary_entity_type TEXT NULL,
  primary_entity_value TEXT NULL,
  -- The key it would have been grouped by; NULL when it would open nothing.
  grouping_key TEXT NULL,
  PRIMARY KEY (time, id)
);

SELECT create_hypertable('test_detections', 'time', chunk_time_interval => INTERVAL '1 day', if_not_exists => TRUE);
SELECT add_retention_policy('test_detections', INTERVAL '30 days', if_not_exists => TRUE);

CREATE INDEX IF NOT EXISTS idx_test_detections_rule
  ON test_detections (sigma_rule_id, time DESC);
CREATE INDEX IF NOT EXISTS idx_test_detections_org
  ON test_detections (organization_id, time DESC);
CREATE INDEX IF NOT EXISTS idx_test_detections_project
  ON test_detections (project_id, time DESC);
CREATE INDEX IF NOT EXISTS idx_test_detections_log
  ON test_detections (log_id);

-- ----------------------------------------------------------------------------
-- Samples and versions
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sigma_rule_samples (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  sigma_rule_id UUID NOT NULL REFERENCES sigma_rules(id) ON DELETE CASCADE,
  -- Project the log comes from: its mappings and aliases apply. NULL = the organization's.
  project_id UUID NULL REFERENCES projects(id) ON DELETE SET NULL,
  name TEXT NULL,
  -- The log as the engine sees it, already masked.
  log JSONB NOT NULL,
  should_match BOOLEAN NOT NULL,
  -- Last try; NULL = never tried, or the rule could not be evaluated.
  last_matched BOOLEAN NULL,
  last_error TEXT NULL,
  last_checked_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sigma_rule_samples_rule
  ON sigma_rule_samples (sigma_rule_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sigma_rule_samples_org
  ON sigma_rule_samples (organization_id);

CREATE TABLE IF NOT EXISTS sigma_rule_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  sigma_rule_id UUID NOT NULL REFERENCES sigma_rules(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  -- 'created' | 'edited' | 'synced' | 'pack' | 'restored' | 'upgrade' (rewritten
  -- by a new version of the engine) | 'before' (what the first change found)
  origin TEXT NOT NULL,
  yaml TEXT NOT NULL,
  -- Commit it came from, or the version it restores.
  source_commit TEXT NULL,
  restored_from INTEGER NULL,
  created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (sigma_rule_id, version)
);

CREATE INDEX IF NOT EXISTS idx_sigma_rule_versions_org
  ON sigma_rule_versions (organization_id);

-- ----------------------------------------------------------------------------
-- What a synchronization changed
-- ----------------------------------------------------------------------------
ALTER TABLE sigma_sync_runs
  -- NULL = SigmaHQ.
  ADD COLUMN IF NOT EXISTS repository_id UUID NULL REFERENCES sigma_repositories(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS previous_commit TEXT NULL,
  -- 'applied' | 'waiting' for a review | 'dismissed' | 'replaced' by a newer run
  ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'applied'
    CHECK (state IN ('applied', 'waiting', 'dismissed', 'replaced')),
  ADD COLUMN IF NOT EXISTS added INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS changed INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS removed INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS invalid INTEGER NOT NULL DEFAULT 0,
  -- Who asked for it, NULL = the nightly run; who reviewed it, and when.
  ADD COLUMN IF NOT EXISTS started_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS decided_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS idx_sigma_sync_runs_repository
  ON sigma_sync_runs (repository_id, started_at DESC) WHERE repository_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS sigma_sync_changes (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES sigma_sync_runs(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('added', 'changed', 'moved', 'removed', 'invalid')),
  path TEXT NOT NULL,
  previous_path TEXT NULL,
  -- Which rule of a file with several.
  position INTEGER NOT NULL DEFAULT 0,
  sigma_id TEXT NULL,
  title TEXT NULL,
  sigma_rule_id UUID NULL REFERENCES sigma_rules(id) ON DELETE SET NULL,
  before_yaml TEXT NULL,
  after_yaml TEXT NULL,
  -- Why it is invalid, or what to know about it.
  message TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_sigma_sync_changes_run
  ON sigma_sync_changes (run_id, id);
CREATE INDEX IF NOT EXISTS idx_sigma_sync_changes_rule
  ON sigma_sync_changes (sigma_rule_id) WHERE sigma_rule_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sigma_sync_changes_org
  ON sigma_sync_changes (organization_id);

-- ----------------------------------------------------------------------------
-- Compliance tags
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sigma_rule_compliance_tags (
  sigma_rule_id UUID NOT NULL REFERENCES sigma_rules(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  framework TEXT NOT NULL,
  control TEXT NOT NULL,
  -- A dismissed proposal is kept, so that it is not proposed again.
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('proposed', 'confirmed', 'dismissed')),
  -- 'pack' | 'technique' | 'manual'
  origin TEXT NOT NULL,
  decided_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sigma_rule_id, framework, control)
);

CREATE INDEX IF NOT EXISTS idx_sigma_rule_compliance_tags_control
  ON sigma_rule_compliance_tags (organization_id, framework, control);

-- What the organization counts in its ATT&CK coverage: platforms it does not
-- have, tactics it wants in. NULL = the defaults.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS attack_scope JSONB NULL;

-- ----------------------------------------------------------------------------
-- Case fields
-- ----------------------------------------------------------------------------
ALTER TABLE incidents
  -- NULL = the one proposed from the severity.
  ADD COLUMN IF NOT EXISTS priority TEXT NULL CHECK (priority IN ('P1', 'P2', 'P3', 'P4')),
  ADD COLUMN IF NOT EXISTS tlp TEXT NULL
    CHECK (tlp IN ('RED', 'AMBER+STRICT', 'AMBER', 'GREEN', 'CLEAR')),
  -- Text or link of another system's ticket, written by people. The link of an
  -- external source is another column.
  ADD COLUMN IF NOT EXISTS case_reference TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_incidents_org_priority
  ON incidents (organization_id, priority) WHERE priority IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_incidents_org_tlp
  ON incidents (organization_id, tlp) WHERE tlp IS NOT NULL;

-- The function of migration 062, with the case fields in the history.
CREATE OR REPLACE FUNCTION log_incident_change()
RETURNS TRIGGER AS $$
DECLARE
  actor UUID := NULLIF(current_setting('logtide.actor_user_id', true), '')::uuid;
  reason TEXT := NULLIF(current_setting('logtide.change_reason', true), '');
  meta JSONB := CASE WHEN reason IS NULL THEN NULL ELSE jsonb_build_object('reason', reason) END;
BEGIN
  IF OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO incident_history (incident_id, user_id, action, field_name, old_value, new_value, metadata)
    VALUES (NEW.id, actor, 'status_change', 'status', OLD.status, NEW.status, meta);
  END IF;

  IF OLD.assignee_id IS DISTINCT FROM NEW.assignee_id THEN
    INSERT INTO incident_history (incident_id, user_id, action, field_name, old_value, new_value, metadata)
    VALUES (NEW.id, actor, 'assignment_change', 'assignee_id', OLD.assignee_id::TEXT, NEW.assignee_id::TEXT, meta);
  END IF;

  IF OLD.severity IS DISTINCT FROM NEW.severity THEN
    INSERT INTO incident_history (incident_id, user_id, action, field_name, old_value, new_value, metadata)
    VALUES (NEW.id, actor, 'severity_change', 'severity', OLD.severity, NEW.severity, meta);
  END IF;

  IF OLD.priority IS DISTINCT FROM NEW.priority THEN
    INSERT INTO incident_history (incident_id, user_id, action, field_name, old_value, new_value, metadata)
    VALUES (NEW.id, actor, 'priority_change', 'priority', OLD.priority, NEW.priority, meta);
  END IF;

  IF OLD.tlp IS DISTINCT FROM NEW.tlp THEN
    INSERT INTO incident_history (incident_id, user_id, action, field_name, old_value, new_value, metadata)
    VALUES (NEW.id, actor, 'tlp_change', 'tlp', OLD.tlp, NEW.tlp, meta);
  END IF;

  IF OLD.case_reference IS DISTINCT FROM NEW.case_reference THEN
    INSERT INTO incident_history (incident_id, user_id, action, field_name, old_value, new_value, metadata)
    VALUES (NEW.id, actor, 'reference_change', 'case_reference', OLD.case_reference, NEW.case_reference, meta);
  END IF;

  -- Resolving stamps resolved_at unless the caller set one explicitly.
  IF NEW.status = 'resolved' AND OLD.status IS DISTINCT FROM 'resolved'
     AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at THEN
    NEW.resolved_at = NOW();
  END IF;

  -- An active incident carries no resolution.
  IF NEW.status IN ('open', 'investigating') THEN
    NEW.resolved_at = NULL;
    NEW.resolved_by = NULL;
  END IF;

  -- An open incident is not acknowledged.
  IF NEW.status = 'open' THEN
    NEW.acknowledged_at = NULL;
    NEW.acknowledged_by = NULL;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- A deleted organization accepts no new rows (migration 100).
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sigma_repositories', 'sigma_rule_samples', 'sigma_rule_compliance_tags'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS refuse_deleted_organization ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER refuse_deleted_organization BEFORE INSERT OR UPDATE OF organization_id ON %I '
      'FOR EACH ROW EXECUTE FUNCTION refuse_deleted_organization(''organization'')', t);
  END LOOP;
END
$$;

SET LOCAL lock_timeout TO DEFAULT;
SET LOCAL statement_timeout TO DEFAULT;
