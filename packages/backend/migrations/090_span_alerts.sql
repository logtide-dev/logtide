-- ============================================================================
-- Migration 090: Span alert rules (1.9)
--
-- A fourth alert rule kind, `span`, stored with the other alert rules:
--   alert_rules.span_config   the rule definition (measure, span filters,
--                             group by, condition, threshold, window,
--                             for N evaluations, severity, minimum spans)
--   alert_rules.last_error    why the last evaluation failed (null when the
--   alert_rules.last_error_at last one succeeded)
--
-- A span rule belongs to exactly one project (spans are queried per project)
-- and reuses alert_metric_instances for its per-group lifecycle state.
--
-- Additive only: new nullable columns and the alert_type / threshold-only
-- constraints widened to accept the new kind (renotify is allowed on span
-- rules too; the text query stays threshold-only).
-- Idempotent: IF NOT EXISTS everywhere, constraints dropped and re-added.
-- ============================================================================

ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS span_config JSONB NULL;
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS last_error TEXT NULL;
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS last_error_at TIMESTAMPTZ NULL;

ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS chk_alert_type;
ALTER TABLE alert_rules
  ADD CONSTRAINT chk_alert_type
  CHECK (alert_type IN ('threshold', 'rate_of_change', 'metric', 'span'));

ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS chk_alert_rules_threshold_only;
ALTER TABLE alert_rules
  ADD CONSTRAINT chk_alert_rules_threshold_only
  CHECK (
    (alert_type = 'threshold' OR query IS NULL)
    AND (alert_type IN ('threshold', 'metric', 'span') OR renotify_minutes IS NULL)
  );

ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS chk_alert_rules_span_config;
ALTER TABLE alert_rules
  ADD CONSTRAINT chk_alert_rules_span_config
  CHECK ((alert_type = 'span') = (span_config IS NOT NULL));

ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS chk_alert_rules_span_project;
ALTER TABLE alert_rules
  ADD CONSTRAINT chk_alert_rules_span_project
  CHECK (alert_type <> 'span' OR project_id IS NOT NULL);

-- A worker older than 1.9 reads span rules as log rules and fires at
-- count >= threshold: the log threshold of a span rule is one it never reaches.
UPDATE alert_rules SET threshold = 2147483647 WHERE alert_type = 'span' AND threshold <> 2147483647;
