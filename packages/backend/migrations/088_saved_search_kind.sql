-- ============================================================================
-- Migration 088: saved searches get a kind (1.9)
-- The saved searches table also stores saved trace views. `kind` keeps the two
-- apart: 'logs' for the log explorer searches (every existing row), 'traces'
-- for trace list views. Additive only: one column with a default, one index.
-- ============================================================================

ALTER TABLE saved_searches
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'logs'
  CONSTRAINT saved_searches_kind_check CHECK (kind IN ('logs', 'traces'));

CREATE INDEX IF NOT EXISTS idx_saved_searches_org_kind ON saved_searches (organization_id, kind, visibility);
