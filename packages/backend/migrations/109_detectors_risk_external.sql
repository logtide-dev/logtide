-- ============================================================================
-- Migration 109: detectors, risk score, external sources (1.10)
--
-- Additive: no existing row changes and nothing is switched on. detection_events
-- is a hypertable with compression: dropping NOT NULL and adding nullable
-- columns without a default only touch the catalog, no chunk is rewritten or
-- decompressed. "Exactly one source" is kept by the code: a constraint would
-- have to be checked against the compressed chunks.
--
--   * detection_events: a detection comes from a Sigma rule, a detector or a
--     rule of an external tool; exactly one of the three columns is set.
--   * test_detections (migration 108) and sigma_rule_exceptions: the same three
--     sources. What a detector in test finds goes to test_detections, like that
--     of a rule in test, never to detection_events.
--   * detectors, logins and known places (impossible travel), volume windows.
--   * external_rules: the rules of an external tool, one per receiver and id.
--   * risk score: entity groups, resets, settings of the organization.
--   * receivers: three new types, what they do with incidents, the lowest level.
--   * incidents: the source 'external', and what an external source says.
-- ============================================================================

-- Fail fast behind a long query instead of queueing every read and write of
-- these tables behind the lock; the migration runs again at the next start.
SET LOCAL lock_timeout = '10s';
-- The statement limit of the pool (30 s) is for requests: indexes on a large
-- detection_events take longer.
SET LOCAL statement_timeout = 0;

-- ----------------------------------------------------------------------------
-- Detectors
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS detectors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- NULL = every project of the organization.
  project_id UUID NULL REFERENCES projects(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('impossible_travel', 'log_volume')),
  name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'test' CHECK (state IN ('draft', 'test', 'production', 'off')),
  severity TEXT NOT NULL DEFAULT 'high' CHECK (severity IN ('critical', 'high', 'medium', 'low', 'informational')),
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- What happens when it fires: an incident, a notice to the channels, or both.
  opens_incident BOOLEAN NOT NULL DEFAULT TRUE,
  channel_ids UUID[] NULL,
  email_recipients TEXT[] NULL,
  last_fired_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_detectors_org ON detectors (organization_id, type);

-- Successful logins with their place, kept for 30 days.
CREATE TABLE IF NOT EXISTS detector_logins (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  detector_id UUID NOT NULL REFERENCES detectors(id) ON DELETE CASCADE,
  user_key TEXT NOT NULL,
  -- NULL when the address is masked and only the coordinates are known.
  ip TEXT NULL,
  place TEXT NOT NULL,
  country TEXT NULL,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  accuracy_km INTEGER NOT NULL DEFAULT 0,
  log_id UUID NOT NULL,
  log_time TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (detector_id, log_id)
);
CREATE INDEX IF NOT EXISTS idx_detector_logins_user ON detector_logins (detector_id, user_key, log_time);
CREATE INDEX IF NOT EXISTS idx_detector_logins_ip ON detector_logins (detector_id, ip, log_time) WHERE ip IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_detector_logins_expiry ON detector_logins (log_time);
CREATE INDEX IF NOT EXISTS idx_detector_logins_project ON detector_logins (project_id);

-- Pairs of places a user moves between.
CREATE TABLE IF NOT EXISTS detector_known_places (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  detector_id UUID NOT NULL REFERENCES detectors(id) ON DELETE CASCADE,
  user_key TEXT NOT NULL,
  -- The two places in alphabetical order.
  place_a TEXT NOT NULL,
  place_b TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'seen' CHECK (status IN ('seen', 'learned', 'confirmed')),
  seen_days DATE[] NOT NULL DEFAULT '{}',
  last_alerted_at TIMESTAMPTZ NULL,
  confirmed_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (detector_id, user_key, place_a, place_b)
);

-- A place confirmed for a while (a trip) stops counting on its own.
ALTER TABLE detector_known_places ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NULL;

-- Addresses many users log in from, proposed to an analyst: an office, a VPN or an attack.
CREATE TABLE IF NOT EXISTS detector_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  detector_id UUID NOT NULL REFERENCES detectors(id) ON DELETE CASCADE,
  ip TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'office', 'vpn', 'attack')),
  users INTEGER NOT NULL DEFAULT 1,
  -- A merge of incidents moves it to the surviving one.
  incident_id UUID NULL REFERENCES incidents(id) ON DELETE SET NULL,
  proposed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_notice_at TIMESTAMPTZ NULL,
  decided_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ NULL,
  UNIQUE (detector_id, ip)
);
CREATE INDEX IF NOT EXISTS idx_detector_addresses_incident
  ON detector_addresses (incident_id) WHERE incident_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_detector_addresses_org ON detector_addresses (organization_id);

-- Counts of 15 minute windows, kept for 5 weeks.
CREATE TABLE IF NOT EXISTS service_volume_windows (
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  detector_id UUID NOT NULL REFERENCES detectors(id) ON DELETE CASCADE,
  service TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  anomalous BOOLEAN NOT NULL DEFAULT FALSE,
  in_incident BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (detector_id, project_id, service, window_start)
);
CREATE INDEX IF NOT EXISTS idx_service_volume_windows_expiry ON service_volume_windows (window_start);
CREATE INDEX IF NOT EXISTS idx_service_volume_windows_project ON service_volume_windows (project_id);

-- The count first read when the window closed.
ALTER TABLE service_volume_windows ADD COLUMN IF NOT EXISTS first_total BIGINT NULL;

-- Where the judgement of each watched service stands.
CREATE TABLE IF NOT EXISTS service_volume_states (
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  detector_id UUID NOT NULL REFERENCES detectors(id) ON DELETE CASCADE,
  service TEXT NOT NULL,
  watched_since TIMESTAMPTZ NOT NULL,
  judged_until TIMESTAMPTZ NULL,
  delay_windows SMALLINT NOT NULL DEFAULT 0,
  episodes JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (detector_id, project_id, service)
);
CREATE INDEX IF NOT EXISTS idx_service_volume_states_project ON service_volume_states (project_id);
CREATE INDEX IF NOT EXISTS idx_service_volume_states_org ON service_volume_states (organization_id);

-- State the job of a detector keeps (held notices); never returned as configuration.
ALTER TABLE detectors ADD COLUMN IF NOT EXISTS runtime JSONB NULL;

-- ----------------------------------------------------------------------------
-- Rules of external tools
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS external_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- NULL once the receiver is deleted: its detections and exceptions stay.
  receiver_id UUID NULL REFERENCES receivers(id) ON DELETE SET NULL,
  -- The id the tool gives the rule.
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'informational')),
  mitre_tactics TEXT[] NULL,
  mitre_techniques TEXT[] NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_external_rules ON external_rules (receiver_id, external_id)
  WHERE receiver_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_external_rules_org ON external_rules (organization_id);

-- ----------------------------------------------------------------------------
-- Detections
-- ----------------------------------------------------------------------------
ALTER TABLE detection_events ALTER COLUMN sigma_rule_id DROP NOT NULL;
-- No foreign keys: like sigma_rule_id (migration 107), a detection outlives its source.
ALTER TABLE detection_events ADD COLUMN IF NOT EXISTS detector_id UUID;
ALTER TABLE detection_events ADD COLUMN IF NOT EXISTS external_rule_id UUID;

CREATE INDEX IF NOT EXISTS idx_detection_events_detector
  ON detection_events (detector_id, time DESC) WHERE detector_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_detection_events_external_rule
  ON detection_events (external_rule_id, time DESC) WHERE external_rule_id IS NOT NULL;

-- What rules and detectors in test find. The table is small and never
-- compressed: here the one source can be a constraint.
ALTER TABLE test_detections ADD COLUMN IF NOT EXISTS detector_id UUID NULL REFERENCES detectors(id) ON DELETE CASCADE;
ALTER TABLE test_detections ADD COLUMN IF NOT EXISTS external_rule_id UUID NULL REFERENCES external_rules(id) ON DELETE CASCADE;

ALTER TABLE test_detections DROP CONSTRAINT IF EXISTS test_detections_one_source;
ALTER TABLE test_detections ADD CONSTRAINT test_detections_one_source
  CHECK (num_nonnulls(sigma_rule_id, detector_id, external_rule_id) = 1);

CREATE INDEX IF NOT EXISTS idx_test_detections_detector
  ON test_detections (detector_id, time DESC) WHERE detector_id IS NOT NULL;

-- Detections of one entity, whatever its position among the entities.
CREATE INDEX IF NOT EXISTS idx_detection_events_entities
  ON detection_events USING GIN (entities jsonb_path_ops) WHERE entities IS NOT NULL;

-- ----------------------------------------------------------------------------
-- Exceptions
-- ----------------------------------------------------------------------------
ALTER TABLE sigma_rule_exceptions
  ALTER COLUMN sigma_rule_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS detector_id UUID NULL REFERENCES detectors(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS external_rule_id UUID NULL REFERENCES external_rules(id) ON DELETE CASCADE;

ALTER TABLE sigma_rule_exceptions DROP CONSTRAINT IF EXISTS sigma_rule_exceptions_one_source;
ALTER TABLE sigma_rule_exceptions ADD CONSTRAINT sigma_rule_exceptions_one_source
  CHECK (num_nonnulls(sigma_rule_id, detector_id, external_rule_id) = 1);

CREATE INDEX IF NOT EXISTS idx_sigma_rule_exceptions_detector
  ON sigma_rule_exceptions (detector_id) WHERE detector_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sigma_rule_exceptions_external_rule
  ON sigma_rule_exceptions (external_rule_id) WHERE external_rule_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- Risk score
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS entity_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('ip', 'host', 'user')),
  -- Values, with * and, for addresses, ranges.
  members TEXT[] NOT NULL DEFAULT '{}',
  threshold INTEGER NULL,
  excluded BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_entity_groups_org ON entity_groups (organization_id);

CREATE TABLE IF NOT EXISTS entity_risk_resets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('ip', 'host', 'user')),
  entity_value TEXT NOT NULL,
  reset_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reset_by UUID NULL REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_entity_risk_resets
  ON entity_risk_resets (organization_id, entity_type, entity_value, reset_at);

-- Why somebody reset a score by hand.
ALTER TABLE entity_risk_resets ADD COLUMN IF NOT EXISTS reason TEXT NULL;

CREATE TABLE IF NOT EXISTS organization_detection_settings (
  organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  -- The score of users stays off until an owner turns it on.
  user_risk_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  user_risk_enabled_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  user_risk_enabled_at TIMESTAMPTZ NULL,
  -- Addresses and ranges of the organization's VPNs, for impossible travel.
  trusted_ips TEXT[] NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- IP and host score opens incidents only once an owner or admin turns it on; NULL = off.
ALTER TABLE organization_detection_settings ADD COLUMN IF NOT EXISTS entity_risk_enabled_at TIMESTAMPTZ NULL;
-- Last detection (time, id) the recovery job of the risk score has looked at. NULL = none yet.
ALTER TABLE organization_detection_settings ADD COLUMN IF NOT EXISTS risk_swept_until TIMESTAMPTZ NULL;
ALTER TABLE organization_detection_settings ADD COLUMN IF NOT EXISTS risk_swept_id UUID NULL;

-- ----------------------------------------------------------------------------
-- Receivers and incidents from external sources
-- ----------------------------------------------------------------------------
ALTER TABLE receivers DROP CONSTRAINT IF EXISTS receivers_adapter_type_check;
ALTER TABLE receivers ADD CONSTRAINT receivers_adapter_type_check
  CHECK (adapter_type IN ('github', 'uptime', 'odoo', 'generic', 'grafana', 'alertmanager', 'wazuh'));
-- NULL = the receiver only produces logs, as before.
ALTER TABLE receivers ADD COLUMN IF NOT EXISTS incident_settings JSONB NULL;
-- 'wazuh' only: alerts from this level up are detections too; NULL = 7.
ALTER TABLE receivers ADD COLUMN IF NOT EXISTS min_level SMALLINT NULL CHECK (min_level BETWEEN 0 AND 16);

ALTER TABLE incidents DROP CONSTRAINT IF EXISTS incidents_source_check;
ALTER TABLE incidents ADD CONSTRAINT incidents_source_check
  CHECK (source IN ('sigma', 'alert', 'monitor', 'manual', 'hardware', 'external')) NOT VALID;

ALTER TABLE incidents
  ADD COLUMN IF NOT EXISTS receiver_id UUID NULL REFERENCES receivers(id) ON DELETE SET NULL,
  -- Link to the source's own page, http or https only.
  ADD COLUMN IF NOT EXISTS external_url TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_incidents_receiver
  ON incidents (receiver_id, created_at) WHERE receiver_id IS NOT NULL;

-- Which incident a key of a receiver feeds. Keys of two receivers never meet.
CREATE TABLE IF NOT EXISTS external_incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  receiver_id UUID NOT NULL REFERENCES receivers(id) ON DELETE CASCADE,
  external_key TEXT NOT NULL,
  -- NULL remembers a "resolved" that came before its "open", for a few minutes.
  incident_id UUID NULL REFERENCES incidents(id) ON DELETE CASCADE,
  source_status TEXT NOT NULL CHECK (source_status IN ('open', 'resolved')),
  -- Newest start the source reported, to tell a repeat from something new.
  episode_started_at TIMESTAMPTZ NULL,
  -- True when the key was put in the incident that collects a flood.
  collected BOOLEAN NOT NULL DEFAULT FALSE,
  resolved_at TIMESTAMPTZ NULL,
  -- Arrival of the newest message applied: an older one changes nothing.
  last_received_at TIMESTAMPTZ NOT NULL,
  -- A notice still to be queued.
  notice_pending BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (receiver_id, external_key)
);
CREATE INDEX IF NOT EXISTS idx_external_incidents_incident ON external_incidents (incident_id);
CREATE INDEX IF NOT EXISTS idx_external_incidents_org ON external_incidents (organization_id);

-- A deleted organization accepts no new rows (migration 100).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['detectors', 'detector_addresses', 'entity_groups', 'entity_risk_resets', 'organization_detection_settings'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS refuse_deleted_organization ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER refuse_deleted_organization BEFORE INSERT OR UPDATE OF organization_id ON %I '
      'FOR EACH ROW EXECUTE FUNCTION refuse_deleted_organization(''organization'')', t);
  END LOOP;
END
$$;

SET LOCAL lock_timeout TO DEFAULT;
SET LOCAL statement_timeout TO DEFAULT;
