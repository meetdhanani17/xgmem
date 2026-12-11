-- Document import: a user uploads a file (PDF, Word, text); its text is extracted, redacted and
-- kept here until a worker has turned it into memories with the LLM, one window at a time.
-- Read through the API by the uploader only. The extracted text is deleted once processed.
CREATE TABLE document_imports (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  user_id         uuid NOT NULL,
  space_id        uuid NOT NULL REFERENCES memory_spaces ON DELETE CASCADE,
  context         text,             -- as memories.context: where a personal import applies
  filename        text NOT NULL,
  format          text NOT NULL CHECK (format IN ('pdf', 'docx', 'doc', 'txt', 'md')),
  bytes           int NOT NULL,
  chars           int NOT NULL,
  truncated       boolean NOT NULL DEFAULT false,
  content         text,             -- extracted, redacted text; NULL once processed
  windows         int NOT NULL,     -- LLM calls needed
  windows_done    int NOT NULL DEFAULT 0,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  error           text,
  found           int NOT NULL DEFAULT 0, -- memories the model proposed
  saved           int NOT NULL DEFAULT 0, -- saved (not duplicates, confident enough)
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_members (organization_id, user_id) ON DELETE CASCADE
);
CREATE INDEX document_imports_due ON document_imports (created_at) WHERE status IN ('pending', 'processing');
CREATE INDEX document_imports_user ON document_imports (organization_id, user_id, created_at DESC);

-- Which import a memory came from (the dashboard links back to it).
ALTER TABLE memories ADD COLUMN source_document uuid REFERENCES document_imports ON DELETE SET NULL;
