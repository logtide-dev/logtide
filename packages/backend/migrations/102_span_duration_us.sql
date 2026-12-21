-- ============================================================================
-- Migration 102: Span duration in microseconds (1.9.2)
-- duration_us keeps the exact length of a span from its OTLP nanosecond
-- timestamps, so spans shorter than a millisecond no longer read as 0 ms.
-- duration_ms stays the column every aggregate reads. Nullable, no default
-- (the chunks of the hypertable may be compressed): spans stored before this
-- migration read their whole milliseconds.
-- ============================================================================

ALTER TABLE spans
  ADD COLUMN IF NOT EXISTS duration_us BIGINT;
