-- ============================================================================
-- Migration 087: Span instrumentation scope
-- scope_name and scope_version keep the OTLP instrumentation scope a span was
-- recorded with (for example otel-pg 0.51.0). Nullable, no default: existing
-- spans and spans sent without a scope read back as unknown.
-- ============================================================================

ALTER TABLE spans
  ADD COLUMN IF NOT EXISTS scope_name TEXT,
  ADD COLUMN IF NOT EXISTS scope_version TEXT;
