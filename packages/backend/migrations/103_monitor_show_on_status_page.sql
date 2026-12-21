-- ============================================================================
-- Migration 103: Per-monitor visibility on the public status page (1.9.3)
-- A monitor can be kept off the public status page (and out of its overall
-- banner) while it keeps being checked. Default true: every existing monitor
-- stays visible.
-- ============================================================================

ALTER TABLE monitors
  ADD COLUMN IF NOT EXISTS show_on_status_page BOOLEAN NOT NULL DEFAULT true;
