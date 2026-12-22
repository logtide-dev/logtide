-- ============================================================================
-- Migration 112: preferences of the account, time zone of digests (1.10)
--
-- How a person wants to see times, on every computer they sign in from. NULL
-- means never chosen: the browser's own setting applies, and is copied here the
-- first time. time_zone is an IANA name, 'UTC' or 'browser'.
--
-- A digest is scheduled and split into days in its own zone. The ones that
-- exist stay on UTC until someone changes them.
-- ============================================================================

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS time_zone TEXT,
  ADD COLUMN IF NOT EXISTS hour12 BOOLEAN,
  ADD COLUMN IF NOT EXISTS theme TEXT CHECK (theme IN ('light', 'dark', 'system'));

ALTER TABLE digest_configs
  ADD COLUMN IF NOT EXISTS time_zone TEXT NOT NULL DEFAULT 'UTC';
