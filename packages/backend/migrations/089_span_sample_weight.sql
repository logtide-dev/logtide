-- ============================================================================
-- Migration 089: Span sample weight
-- sample_weight says how many spans a stored one stands for: 1 / the
-- probability it was sampled with. Nullable, no default (the chunks of the
-- hypertable may be compressed): a missing weight reads as 1, so spans stored
-- before this migration keep counting as one.
-- ============================================================================

ALTER TABLE spans
  ADD COLUMN IF NOT EXISTS sample_weight DOUBLE PRECISION;
