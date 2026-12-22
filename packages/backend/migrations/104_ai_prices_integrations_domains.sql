-- Telegram, Pushover, ntfy and Jira Service Management notification channels.
-- Their secrets live in config, encrypted when LOGTIDE_ENCRYPTION_KEY is set.
-- Additive, notification_channels is a small table.

ALTER TABLE notification_channels DROP CONSTRAINT IF EXISTS notification_channels_type_check;
ALTER TABLE notification_channels ADD CONSTRAINT notification_channels_type_check
  CHECK (type IN ('email', 'webhook', 'pagerduty', 'telegram', 'pushover', 'ntfy', 'jsm'));

-- Issue trackers. The token is sealed with LOGTIDE_ENCRYPTION_KEY (never stored
-- without one); config holds only what is not secret.
CREATE TABLE IF NOT EXISTS issue_integrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'linear', 'jira')),
  name TEXT NOT NULL,
  account TEXT NOT NULL,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'reconnect')),
  -- Set when the tracker limits requests: states are not read again before it.
  paused_until TIMESTAMPTZ,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, name),
  UNIQUE (id, organization_id)
);

-- Where issues of a project's errors go. The composite key keeps a destination
-- from pointing at another organization's integration.
CREATE TABLE IF NOT EXISTS project_issue_destinations (
  project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  integration_id UUID NOT NULL,
  destination_id TEXT NOT NULL,
  destination_name TEXT NOT NULL,
  issue_type_id TEXT,
  issue_type_name TEXT,
  labels TEXT[] NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (integration_id, organization_id)
    REFERENCES issue_integrations(id, organization_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_project_issue_destinations_org
  ON project_issue_destinations (organization_id);

-- The one issue of an error group. The row is taken before the tracker is
-- called, so the unique constraint lets only one request create it.
CREATE TABLE IF NOT EXISTS error_group_issues (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  error_group_id UUID NOT NULL REFERENCES error_groups(id) ON DELETE CASCADE,
  integration_id UUID REFERENCES issue_integrations(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'linear', 'jira')),
  state TEXT NOT NULL CHECK (state IN ('creating', 'linked', 'needs_check')),
  -- Which attempt owns a 'creating' row: a late answer of an older one is dropped.
  claim UUID NOT NULL DEFAULT gen_random_uuid(),
  destination_name TEXT,
  issue_key TEXT,
  issue_url TEXT,
  issue_scope TEXT,
  -- Linear: the id that stays when an issue moves and its key changes.
  issue_external_id TEXT,
  issue_state TEXT CHECK (issue_state IN ('open', 'closed')),
  state_checked_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, error_group_id)
);
CREATE INDEX IF NOT EXISTS idx_error_group_issues_group ON error_group_issues (error_group_id);
CREATE INDEX IF NOT EXISTS idx_error_group_issues_integration ON error_group_issues (integration_id);
