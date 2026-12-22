-- ============================================================================
-- Migration 111: the source a dashboard was made from
-- ============================================================================
-- "Customize" on a host or service page opens the copy that already exists. The
-- copy is found by source ('host:<name>' or 'service:<name>'), so a rename does
-- not lose it. Null for every other dashboard, and for copies made before.

ALTER TABLE custom_dashboards ADD COLUMN IF NOT EXISTS source_ref TEXT;

CREATE INDEX IF NOT EXISTS idx_custom_dashboards_source
  ON custom_dashboards(organization_id, source_ref)
  WHERE source_ref IS NOT NULL;
