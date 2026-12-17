-- ============================================================================
-- Migration 097: Index for the search of spans by attribute (1.9)
--
-- `user.id equals 123` read and tested every span of the project in the
-- range. A GIN index with jsonb_path_ops answers it (attributes @> '{...}').
--
-- ON ONLY: the index is declared on the hypertable and built for the chunks
-- created from now on (a new one starts every 7 days), so this takes no time
-- and ingestion does not wait, whatever the size of the table. Compressed
-- chunks have no use for it. A chunk that exists and is not compressed yet can
-- get it by hand, without blocking writes:
--   CREATE INDEX CONCURRENTLY ON _timescaledb_internal.<chunk>
--     USING gin (attributes jsonb_path_ops);
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_spans_attributes
  ON ONLY spans USING gin (attributes jsonb_path_ops);
