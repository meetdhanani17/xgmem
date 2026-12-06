-- OAuth 2.1 for MCP clients that can't take a pasted API token (ChatGPT, grok.com, Claude.ai):
-- dynamic client registration, authorization code + PKCE (S256) with consent on the dashboard,
-- short-lived access tokens and rotating refresh tokens. Tokens live in api_tokens like every other
-- credential (SHA-256 only); OAuth access tokens authenticate /mcp and nothing else.

CREATE TABLE oauth_clients (
  id                 text PRIMARY KEY,               -- the client_id handed out at registration
  secret_hash        text,                           -- NULL for public clients (token_endpoint_auth_method "none")
  name               text NOT NULL,
  redirect_uris      text[] NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- One authorization attempt, from /oauth/authorize until the user approves or denies it on the
-- dashboard. Approving turns it into a one-time code (code_hash set).
CREATE TABLE oauth_requests (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id             text NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
  redirect_uri          text NOT NULL,
  state                 text,
  code_challenge        text NOT NULL,
  scope                 text,
  resource              text,
  organization_id       uuid,
  user_id               uuid,
  code_hash             text UNIQUE,
  used_at               timestamptz,
  expires_at            timestamptz NOT NULL,
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_members (organization_id, user_id) ON DELETE CASCADE
);

ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS api_tokens_kind_check;
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_kind_check CHECK (kind IN ('api', 'session', 'invite', 'oauth', 'oauth_refresh'));
ALTER TABLE api_tokens ADD COLUMN client_id text REFERENCES oauth_clients ON DELETE CASCADE;
ALTER TABLE api_tokens ADD CHECK ((kind IN ('oauth', 'oauth_refresh')) = (client_id IS NOT NULL));
CREATE INDEX api_tokens_client ON api_tokens (client_id, user_id) WHERE client_id IS NOT NULL AND revoked_at IS NULL;
