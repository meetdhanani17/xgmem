-- Automatic capture: agent plugins send session transcripts; a worker extracts memories with an LLM.
-- Extracted memories start as 'pending' (not searchable) until someone approves them in the inbox.
ALTER TABLE memories DROP CONSTRAINT memories_status_check;
ALTER TABLE memories ADD CONSTRAINT memories_status_check CHECK (status IN ('active', 'superseded', 'pending'));
ALTER TABLE memories ADD COLUMN source_session text;
CREATE INDEX memories_pending ON memories (space_id) WHERE status = 'pending';

ALTER TABLE projects ADD COLUMN capture_enabled boolean NOT NULL DEFAULT true;

-- One row per agent session. 'open' collects chunks; the worker takes it when the session ended
-- or went quiet, extracts, deletes the chunks and marks it 'done' (or back to 'open' if more arrived).
CREATE TABLE capture_sessions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  user_id         uuid NOT NULL,
  session_key     text NOT NULL,
  agent           text NOT NULL,
  repo            text,
  project_id      uuid REFERENCES projects ON DELETE SET NULL,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'processing', 'done', 'failed')),
  ended           boolean NOT NULL DEFAULT false,
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  error           text,
  last_chunk_at   timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id, agent, session_key),
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_members (organization_id, user_id) ON DELETE CASCADE
);
CREATE INDEX capture_sessions_due ON capture_sessions (last_chunk_at) WHERE status = 'open';

-- Already redacted when stored, and deleted as soon as they are processed.
CREATE TABLE capture_chunks (
  id         bigserial PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES capture_sessions ON DELETE CASCADE,
  content    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX capture_chunks_session ON capture_chunks (session_id, id);
