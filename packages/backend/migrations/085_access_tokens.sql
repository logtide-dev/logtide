-- ============================================================================
-- Migration 085: Access tokens
-- Bearer tokens (lta_ + 64 hex) that authenticate the MCP endpoint only.
-- Owned either by an organization (created by an admin, outlives its creator)
-- or by a user (personal token, removed with the user). Project grants live in
-- access_token_projects when all_projects is false.
-- ============================================================================

CREATE TABLE IF NOT EXISTS access_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL,
  token_hash TEXT NOT NULL,
  token_prefix VARCHAR(16) NOT NULL,
  owner_type VARCHAR(16) NOT NULL,
  organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  scopes TEXT[] NOT NULL,
  all_projects BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT access_tokens_owner_type_check
    CHECK (owner_type IN ('organization', 'user')),
  CONSTRAINT access_tokens_owner_check
    CHECK (
      (owner_type = 'organization' AND organization_id IS NOT NULL AND user_id IS NULL)
      OR (owner_type = 'user' AND user_id IS NOT NULL AND organization_id IS NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_access_tokens_token_hash ON access_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_access_tokens_organization_id ON access_tokens(organization_id);
CREATE INDEX IF NOT EXISTS idx_access_tokens_user_id ON access_tokens(user_id);

CREATE TABLE IF NOT EXISTS access_token_projects (
  token_id UUID NOT NULL REFERENCES access_tokens(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY (token_id, project_id)
);

CREATE INDEX IF NOT EXISTS idx_access_token_projects_project_id ON access_token_projects(project_id);
