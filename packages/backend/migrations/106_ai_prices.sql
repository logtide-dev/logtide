-- ============================================================================
-- Migration 106: Prices of AI models (1.10)
--
-- USD per million tokens, by context tier. ai_prices is the history of the
-- public prices (instance-wide, a row only when a price changes): those of each
-- release ('bundled') and those downloaded from the public list. Empty tiers
-- mean the list has no price from that day. `missed` counts the daily downloads
-- in a row that lacked the model. ai_price_overrides holds what an organization
-- set for itself. `provider` is '' for calls that name none.
-- ============================================================================

CREATE TABLE IF NOT EXISTS ai_prices (
  provider    TEXT NOT NULL,
  model       TEXT NOT NULL,
  valid_from  DATE NOT NULL,
  tiers       JSONB NOT NULL,
  source      TEXT NOT NULL DEFAULT 'downloaded' CHECK (source IN ('bundled', 'downloaded')),
  missed      INTEGER NOT NULL DEFAULT 0,
  missed_on   DATE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, model, valid_from)
);

CREATE TABLE IF NOT EXISTS ai_price_overrides (
  organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider         TEXT NOT NULL,
  model            TEXT NOT NULL,
  valid_from       DATE NOT NULL,
  tiers            JSONB NOT NULL,
  updated_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_id, provider, model, valid_from)
);

DROP TRIGGER IF EXISTS refuse_deleted_organization ON ai_price_overrides;
CREATE TRIGGER refuse_deleted_organization
  BEFORE INSERT ON ai_price_overrides
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_organization('organization');
