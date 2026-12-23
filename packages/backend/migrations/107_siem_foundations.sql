-- ============================================================================
-- Migration 107: SIEM foundations (1.10)
--
-- Additive only. detection_events is a hypertable with compression: its new
-- columns are nullable and have no default, so no chunk is rewritten or
-- decompressed. Detections written before this migration keep NULL everywhere
-- and are never regrouped.
--
--   * detection_events: every entity found, the primary one, the grouping
--     state, the grouping key and the time of the log. A deleted rule no
--     longer takes its detections with it.
--   * incident_grouping_keys: which incident a key feeds, at most one per
--     organization, project and key. The keys an incident lost to a newer one
--     stay as released rows.
--   * incidents: previous incident, incident it was merged into, severity set
--     by hand, last time the incident was notified, notice still to be sent.
--   * organizations: proxy and NAT addresses that never identify an attacker,
--     last summary of security incidents.
--   * sigma_rules: quiet period, result of the support check, evaluation
--     errors, last notice.
--   * logsource mappings, field aliases, overrides of synced rules, results of
--     synchronizations, "can it match" state per rule and project and when it
--     was computed, and what the logs of each service carry.
-- ============================================================================

-- Fail fast behind a long query instead of queueing every read and write of
-- these tables behind the lock; the migration runs again at the next start.
SET LOCAL lock_timeout = '10s';
-- The statement limit of the pool (30 s) is for requests: indexes on a large
-- detection_events take longer.
SET LOCAL statement_timeout = 0;

-- ----------------------------------------------------------------------------
-- Detections
-- ----------------------------------------------------------------------------
ALTER TABLE detection_events ADD COLUMN IF NOT EXISTS entities JSONB;
ALTER TABLE detection_events ADD COLUMN IF NOT EXISTS primary_entity_type TEXT;
ALTER TABLE detection_events ADD COLUMN IF NOT EXISTS primary_entity_value TEXT;
-- 'pending' | 'grouped' | 'apart'; NULL for detections from before the upgrade.
ALTER TABLE detection_events ADD COLUMN IF NOT EXISTS grouping_state TEXT;
-- NULL on a detection that never counts towards an incident (quiet rule, muted
-- key, other category, deleted incident).
ALTER TABLE detection_events ADD COLUMN IF NOT EXISTS grouping_key TEXT;
-- "time" is when the detection was stored, this is the time of its log.
ALTER TABLE detection_events ADD COLUMN IF NOT EXISTS log_time TIMESTAMPTZ;

-- Deleting a rule deleted its detections, also those of open incidents. They
-- carry the title and the level of the rule, so they stay readable without it.
ALTER TABLE detection_events DROP CONSTRAINT IF EXISTS detection_events_sigma_rule_id_fkey;

CREATE INDEX IF NOT EXISTS idx_detection_events_pending
  ON detection_events (organization_id, time)
  WHERE grouping_state = 'pending';
CREATE INDEX IF NOT EXISTS idx_detection_events_grouping_key
  ON detection_events (organization_id, grouping_key, time DESC)
  WHERE grouping_key IS NOT NULL;
-- A job that runs twice finds what it already stored.
CREATE INDEX IF NOT EXISTS idx_detection_events_log
  ON detection_events (log_id)
  WHERE grouping_state IS NOT NULL;
-- The primary key starts with the time, which callers with an id do not have.
CREATE INDEX IF NOT EXISTS idx_detection_events_id
  ON detection_events (id)
  WHERE grouping_state IS NOT NULL;

-- ----------------------------------------------------------------------------
-- Incidents
-- ----------------------------------------------------------------------------
ALTER TABLE incidents
  ADD COLUMN IF NOT EXISTS previous_incident_id UUID NULL REFERENCES incidents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS merged_into_incident_id UUID NULL REFERENCES incidents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS manual_severity TEXT NULL
    CHECK (manual_severity IN ('critical', 'high', 'medium', 'low', 'informational')),
  ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ NULL,
  -- Detections it had when people were last told.
  ADD COLUMN IF NOT EXISTS notified_count INTEGER NULL,
  -- Written with the change it tells about, cleared once queued.
  ADD COLUMN IF NOT EXISTS pending_notice JSONB NULL;

CREATE INDEX IF NOT EXISTS idx_incidents_pending_notice
  ON incidents (organization_id) WHERE pending_notice IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_incidents_previous
  ON incidents (previous_incident_id) WHERE previous_incident_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_incidents_merged_into
  ON incidents (merged_into_incident_id) WHERE merged_into_incident_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS incident_grouping_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NULL REFERENCES projects(id) ON DELETE CASCADE,
  grouping_key TEXT NOT NULL,
  -- NULL when the row only silences the key.
  incident_id UUID NULL REFERENCES incidents(id) ON DELETE CASCADE,
  -- Set when another incident took the key: only the row without it is live.
  released_at TIMESTAMPTZ NULL,
  -- Arrival time of the newest detection that used the key.
  last_detection_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  muted_until TIMESTAMPTZ NULL,
  muted_rule_ids UUID[] NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Two partial indexes because a NULL project must be unique too.
CREATE UNIQUE INDEX IF NOT EXISTS uq_incident_grouping_keys_project
  ON incident_grouping_keys (organization_id, project_id, grouping_key)
  WHERE project_id IS NOT NULL AND released_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_incident_grouping_keys_no_project
  ON incident_grouping_keys (organization_id, grouping_key)
  WHERE project_id IS NULL AND released_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_incident_grouping_keys_incident
  ON incident_grouping_keys (incident_id) WHERE incident_id IS NOT NULL;

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS siem_proxy_ips TEXT[] NULL;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS siem_summary_at TIMESTAMPTZ NULL;

-- ----------------------------------------------------------------------------
-- Sigma rules
-- ----------------------------------------------------------------------------
ALTER TABLE sigma_rules
  -- Until then the rule records detections but opens nothing and notifies nobody.
  ADD COLUMN IF NOT EXISTS quiet_until TIMESTAMPTZ NULL,
  -- Version of the support check that last looked at the rule; NULL = never.
  ADD COLUMN IF NOT EXISTS support_version SMALLINT NULL,
  ADD COLUMN IF NOT EXISTS support_problems JSONB NULL,
  -- 'disabled' | 'quiet': still to be told to the admins.
  ADD COLUMN IF NOT EXISTS support_notice TEXT NULL,
  ADD COLUMN IF NOT EXISTS eval_error_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS eval_error_message TEXT NULL,
  ADD COLUMN IF NOT EXISTS eval_error_at TIMESTAMPTZ NULL,
  -- Last notice of the rule, so its cooldown holds across workers.
  ADD COLUMN IF NOT EXISTS last_notified_at TIMESTAMPTZ NULL;

CREATE TABLE IF NOT EXISTS sigma_logsource_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- Service name, may contain *.
  service_pattern TEXT NOT NULL,
  product TEXT NULL,
  category TEXT NULL,
  service TEXT NULL,
  -- Until then what only this mapping finds opens nothing and notifies nobody.
  quiet_until TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (product IS NOT NULL OR category IS NOT NULL OR service IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sigma_logsource_mappings
  ON sigma_logsource_mappings (
    organization_id,
    COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    service_pattern,
    COALESCE(product, ''), COALESCE(category, ''), COALESCE(service, '')
  );

CREATE TABLE IF NOT EXISTS sigma_field_aliases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- NULL = every mapped service.
  service_pattern TEXT NULL,
  field TEXT NOT NULL,
  -- An empty list switches off the built-in aliases of the field.
  aliases TEXT[] NOT NULL DEFAULT '{}',
  -- Names added recently, quiet until quiet_until like a new mapping.
  quiet_aliases TEXT[] NOT NULL DEFAULT '{}',
  quiet_until TIMESTAMPTZ NULL,
  -- Deleted by hand, but the names it held back are quiet until quiet_until:
  -- "aliases" are then the ones that were in use and are not quiet.
  removed_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sigma_field_aliases
  ON sigma_field_aliases (
    organization_id,
    COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(service_pattern, ''),
    field
  );

-- What an organization changed on a synced or pack rule. A synchronization
-- never touches this table. NULL = keep the source's value.
CREATE TABLE IF NOT EXISTS sigma_rule_overrides (
  sigma_rule_id UUID PRIMARY KEY REFERENCES sigma_rules(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  level TEXT NULL CHECK (level IN ('critical', 'high', 'medium', 'low', 'informational')),
  -- The source's level when the override was made, to tell when it changes.
  source_level TEXT NULL,
  project_ids UUID[] NULL,
  notes TEXT NULL,
  email_recipients TEXT[] NULL,
  channel_ids UUID[] NULL,
  updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sigma_rule_overrides_org
  ON sigma_rule_overrides (organization_id);

CREATE TABLE IF NOT EXISTS sigma_sync_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NULL REFERENCES projects(id) ON DELETE CASCADE,
  commit_hash TEXT NULL,
  success BOOLEAN NOT NULL,
  imported INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  unsupported INTEGER NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sigma_sync_runs_org
  ON sigma_sync_runs (organization_id, started_at DESC);

CREATE TABLE IF NOT EXISTS sigma_sync_entries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES sigma_sync_runs(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- 'error' | 'warning' | 'unsupported'
  status TEXT NOT NULL,
  rule TEXT NOT NULL,
  title TEXT NULL,
  sigma_rule_id UUID NULL REFERENCES sigma_rules(id) ON DELETE SET NULL,
  message TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sigma_sync_entries_run
  ON sigma_sync_entries (run_id, id);
CREATE INDEX IF NOT EXISTS idx_sigma_sync_entries_rule
  ON sigma_sync_entries (sigma_rule_id) WHERE sigma_rule_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS sigma_rule_readiness (
  sigma_rule_id UUID NOT NULL REFERENCES sigma_rules(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('can_match', 'missing_fields', 'unknown', 'no_logs', 'not_supported')),
  missing TEXT[] NOT NULL DEFAULT '{}',
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sigma_rule_id, project_id)
);

CREATE INDEX IF NOT EXISTS idx_sigma_rule_readiness_org
  ON sigma_rule_readiness (organization_id, project_id);

-- When "can it match" was last computed for a project, and asked again.
CREATE TABLE IF NOT EXISTS sigma_readiness_state (
  project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  checked_at TIMESTAMPTZ NULL,
  requested_at TIMESTAMPTZ NULL,
  -- Set while a worker computes it, so that no other one does.
  claimed_at TIMESTAMPTZ NULL,
  -- Services still to be looked at, or to be tried again: when to go on.
  resume_at TIMESTAMPTZ NULL,
  -- Times in a row the services of the project could not even be listed.
  failures INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_sigma_readiness_state_org
  ON sigma_readiness_state (organization_id);

-- What the logs of each service carry, learned one service at a time and kept:
-- a rule or a mapping that changes needs no log to be read again, and work
-- that stops half way goes on from where it was.
CREATE TABLE IF NOT EXISTS sigma_service_facts (
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  service TEXT NOT NULL,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- Metadata key (nested ones dotted) -> day it was last seen.
  keys JSONB NOT NULL DEFAULT '{}'::jsonb,
  products TEXT[] NOT NULL DEFAULT '{}',
  categories TEXT[] NOT NULL DEFAULT '{}',
  -- Newest minute with a log of the service when it was looked at.
  last_minute TIMESTAMPTZ NULL,
  -- NULL until it was looked at once with success.
  checked_at TIMESTAMPTZ NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  retry_at TIMESTAMPTZ NULL,
  PRIMARY KEY (project_id, service)
);

CREATE INDEX IF NOT EXISTS idx_sigma_service_facts_org
  ON sigma_service_facts (organization_id);

-- A deleted organization accepts no new rows (migration 100).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sigma_logsource_mappings', 'sigma_field_aliases', 'sigma_rule_overrides', 'sigma_readiness_state', 'sigma_service_facts'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS refuse_deleted_organization ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER refuse_deleted_organization BEFORE INSERT OR UPDATE OF organization_id ON %I '
      'FOR EACH ROW EXECUTE FUNCTION refuse_deleted_organization(''organization'')', t);
  END LOOP;
END
$$;

SET LOCAL lock_timeout TO DEFAULT;
SET LOCAL statement_timeout TO DEFAULT;
