-- ============================================================================
-- Migration 086: Access token write scopes
-- write_scopes lists the scopes a token may also mutate through MCP tools.
-- It is always a subset of scopes and limited to the writable kinds.
-- Existing rows get an empty array, so they stay read-only.
-- ============================================================================

ALTER TABLE access_tokens
  ADD COLUMN IF NOT EXISTS write_scopes TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE access_tokens DROP CONSTRAINT IF EXISTS access_tokens_write_scopes_subset_check;
ALTER TABLE access_tokens
  ADD CONSTRAINT access_tokens_write_scopes_subset_check
  CHECK (write_scopes <@ scopes);

ALTER TABLE access_tokens DROP CONSTRAINT IF EXISTS access_tokens_write_scopes_writable_check;
ALTER TABLE access_tokens
  ADD CONSTRAINT access_tokens_write_scopes_writable_check
  CHECK (write_scopes <@ ARRAY['alerts','security','errors','monitoring','dashboards']::text[]);
