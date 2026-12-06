-- Web login. Passwords are scrypt hashes. api_tokens now holds three kinds of bearer credential,
-- all random, all stored as SHA-256 only:
--   api     long-lived, for agents (Codex, Cursor, Claude Code); listed and revoked by the user
--   session the dashboard's login session, expires
--   invite  one-time link to set a password (new member, or a reset issued by an admin), expires
-- Only api and session credentials authenticate API calls.
ALTER TABLE users ADD COLUMN password_hash text;
ALTER TABLE api_tokens ADD COLUMN kind text NOT NULL DEFAULT 'api' CHECK (kind IN ('api', 'session', 'invite'));
ALTER TABLE api_tokens ADD COLUMN expires_at timestamptz;
ALTER TABLE api_tokens ADD CHECK (kind = 'api' OR expires_at IS NOT NULL);
CREATE INDEX api_tokens_owner ON api_tokens (organization_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX memories_space_created ON memories (space_id, created_at DESC) WHERE status = 'active';
