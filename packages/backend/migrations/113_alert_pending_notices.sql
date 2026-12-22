-- ============================================================================
-- Migration 113: notices of alert rules on their way to the queue
--
-- Saved in the transaction that marks a rule as notified, deleted once the queue
-- has them. A worker that dies in between, or a queue that refuses, leaves them
-- here and the next evaluation passes offer them again, oldest first.
--
-- Additive: one new table, empty most of the time. No existing row is read or
-- changed. They go with their rule and their organization.
-- ============================================================================

-- The foreign keys need a short lock on alert_rules and organizations: give up
-- behind a long query, the migration runs again at the next start.
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS alert_pending_notices (
  -- The order in which they were decided.
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  rule_id UUID NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  -- Key of the job on the queue, the same at every offer.
  job_key TEXT NOT NULL UNIQUE,
  notice JSONB NOT NULL,
  -- Until then whoever saved or offered it last is still at it.
  offer_after TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_alert_pending_notices_rule ON alert_pending_notices (rule_id, id);
CREATE INDEX IF NOT EXISTS idx_alert_pending_notices_offer ON alert_pending_notices (offer_after);
