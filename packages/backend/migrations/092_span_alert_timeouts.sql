-- ============================================================================
-- Migration 092: Pause of span alert rules that keep timing out (1.9)
--
-- alert_rules.consecutive_timeouts counts the evaluations of a span rule that
-- timed out in a row (0 after a success or an edit). The worker waits longer
-- after each one, up to 15 minutes, so that slow rules do not delay the others.
-- Additive and idempotent.
-- ============================================================================

ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS consecutive_timeouts INTEGER NOT NULL DEFAULT 0;
