-- XGMem server schema v1. Postgres is the system of record AND the search index:
-- pgvector for semantic search, tsvector for lexical/identifier search.
-- Requires the `vector` extension, created by a superuser beforehand (see db/init.sql).

CREATE TABLE organizations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email      text NOT NULL UNIQUE CHECK (email = lower(email)),
  name       text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE organization_members (
  organization_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE TABLE projects (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  name            text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name),
  UNIQUE (organization_id, id)
);

-- Project access is explicit: org membership alone grants none. The composite FKs make it
-- impossible to be a project member without being a member of the project's organization,
-- and leaving the organization removes every project membership in it.
CREATE TABLE project_members (
  organization_id uuid NOT NULL,
  project_id      uuid NOT NULL,
  user_id         uuid NOT NULL,
  role            text NOT NULL CHECK (role IN ('admin', 'member')),
  PRIMARY KEY (project_id, user_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_members (organization_id, user_id) ON DELETE CASCADE
);

-- Maps a normalized git remote (github.com/org/repo) to a project, so agents can scope by repo.
CREATE TABLE repositories (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id      uuid NOT NULL,
  remote          text NOT NULL,
  UNIQUE (organization_id, remote),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id) ON DELETE CASCADE
);

-- A token belongs to one user in one organization. Only the SHA-256 of the token is stored.
CREATE TABLE api_tokens (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  user_id         uuid NOT NULL,
  token_hash      text NOT NULL UNIQUE,
  name            text NOT NULL DEFAULT 'default',
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_used_at    timestamptz,
  revoked_at      timestamptz,
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_members (organization_id, user_id) ON DELETE CASCADE
);

-- Personal spaces are per user per organization, so nothing from one employer's work
-- follows the user into another organization.
CREATE TABLE memory_spaces (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('personal', 'organization', 'project')),
  project_id      uuid,
  owner_user_id   uuid REFERENCES users ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id) ON DELETE CASCADE,
  CHECK ((kind = 'personal') = (owner_user_id IS NOT NULL)),
  CHECK ((kind = 'project') = (project_id IS NOT NULL)),
  UNIQUE NULLS NOT DISTINCT (organization_id, kind, project_id, owner_user_id)
);

CREATE TABLE memories (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id      uuid NOT NULL REFERENCES memory_spaces ON DELETE CASCADE,
  title         text NOT NULL,
  content       text NOT NULL,
  kind          text NOT NULL DEFAULT 'note'
                CHECK (kind IN ('note', 'decision', 'convention', 'preference', 'fact', 'gotcha')),
  origin        text NOT NULL DEFAULT 'AGENT_INFERRED'
                CHECK (origin IN ('USER_ASSERTED', 'REPOSITORY_VERIFIED', 'ADMIN_APPROVED', 'AGENT_INFERRED')),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
  supersedes_id uuid REFERENCES memories ON DELETE SET NULL, -- forget deletes the whole version chain explicitly
  source_agent  text,
  source_repo   text,
  created_by    uuid REFERENCES users ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  embedding     vector(384) NOT NULL, -- bge-small-en-v1.5, L2-normalized
  -- 'simple' config: no stemming, so identifiers, paths and error names match as written.
  tsv           tsvector GENERATED ALWAYS AS (
                  setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('simple', content), 'B')
                ) STORED
);
CREATE INDEX memories_space_status ON memories (space_id, status);
CREATE INDEX memories_embedding ON memories USING hnsw (embedding vector_cosine_ops);
CREATE INDEX memories_tsv ON memories USING gin (tsv);
CREATE UNIQUE INDEX memories_one_successor ON memories (supersedes_id); -- a version is superseded once

-- Records who did what, by id. Never stores memory content or queries' text.
CREATE TABLE audit_logs (
  id              bigserial PRIMARY KEY,
  organization_id uuid,
  user_id         uuid,
  action          text NOT NULL,
  target_id       uuid,
  detail          jsonb,
  at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_org_at ON audit_logs (organization_id, at);

-- ---------- authorization ----------
-- The one definition of "which spaces may this user read / write in this organization".
-- The API uses it to build search filters; RLS below uses it as defense in depth.
CREATE FUNCTION xg_spaces(uid uuid, org uuid, writable boolean) RETURNS SETOF uuid
LANGUAGE sql STABLE AS $$
  SELECT s.id
  FROM memory_spaces s
  JOIN organization_members om ON om.organization_id = s.organization_id AND om.user_id = uid
  WHERE s.organization_id = org
    AND (   (s.kind = 'personal' AND s.owner_user_id = uid)
         OR (s.kind = 'organization' AND (NOT writable OR om.role IN ('owner', 'admin')))
         OR (s.kind = 'project' AND EXISTS (
               SELECT 1 FROM project_members pm WHERE pm.project_id = s.project_id AND pm.user_id = uid)))
$$;

CREATE FUNCTION xg_uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;
CREATE FUNCTION xg_org() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.org_id', true), '')::uuid $$;

-- FORCE: the table owner (the app role) is bound by these policies too. Without app.user_id
-- set for the transaction, no memory is visible or writable.
ALTER TABLE memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE memories FORCE ROW LEVEL SECURITY;
CREATE POLICY memories_read ON memories FOR SELECT
  USING (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), false)));
CREATE POLICY memories_insert ON memories FOR INSERT
  WITH CHECK (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), true)));
CREATE POLICY memories_update ON memories FOR UPDATE
  USING (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), true)))
  WITH CHECK (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), true)));
CREATE POLICY memories_delete ON memories FOR DELETE
  USING (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), true)));
