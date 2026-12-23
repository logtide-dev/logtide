-- ============================================================================
-- Migration 105: domain expiry monitors (#280)
-- A `domain` monitor type, the expiry phase reached (and the announcement still
-- to send) on the monitor status, and one registry lookup cache per domain,
-- shared by every monitor of it. Additive and idempotent.
-- ============================================================================

ALTER TABLE monitors DROP CONSTRAINT IF EXISTS monitors_type_check;
ALTER TABLE monitors ADD CONSTRAINT monitors_type_check
  CHECK (type IN ('http', 'tcp', 'heartbeat', 'log_heartbeat', 'ssl', 'dns', 'domain'));

-- expiry_state: { phase, expiresAt, warningDays, criticalDays }
-- expiry_notice: a phase change not yet turned into incident and notification
ALTER TABLE monitor_status ADD COLUMN IF NOT EXISTS expiry_state JSONB;
ALTER TABLE monitor_status ADD COLUMN IF NOT EXISTS expiry_notice JSONB;
CREATE INDEX IF NOT EXISTS idx_monitor_status_expiry_notice
  ON monitor_status (monitor_id) WHERE expiry_notice IS NOT NULL;

-- Global: what a public registry says about a domain, no tenant data.
CREATE TABLE IF NOT EXISTS domain_expiry_lookups (
  domain          VARCHAR(253) PRIMARY KEY,
  -- NULL after a successful read, else not_published, not_found or unavailable.
  reason          VARCHAR(20),
  -- Last date read from the registry, kept through later failures.
  expires_at      TIMESTAMPTZ,
  source          VARCHAR(10),
  read_at         TIMESTAMPTZ,
  attempted_at    TIMESTAMPTZ,
  failures        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  claimed_until   TIMESTAMPTZ
);
