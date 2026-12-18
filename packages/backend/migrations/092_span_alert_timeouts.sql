-- ============================================================================
-- Migration 092: Pause of span alert rules that keep timing out (1.9)
--
-- alert_rules.consecutive_timeouts counts the evaluations of a span rule that
-- timed out in a row (0 after a success or an edit). The worker waits longer
-- after each one, up to 15 minutes, so that slow rules do not delay the others.
-- Additive and idempotent.
-- ============================================================================

ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS consecutive_timeouts INTEGER NOT NULL DEFAULT 0;

-- Repeated from migration 090 for databases that ran it before it had this line.
-- A worker older than 1.9 reads span rules as log rules and fires at
-- count >= threshold: the log threshold of a span rule is one it never reaches.
UPDATE alert_rules SET threshold = 2147483647 WHERE alert_type = 'span' AND threshold <> 2147483647;
