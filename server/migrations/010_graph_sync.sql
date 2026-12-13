-- Daily knowledge graph sync (src/knowledge/sync.ts). It runs with no user behind it, marked as the
-- knowledge worker (app.kg_worker), and needs to read every space's memories and add the missing
-- ones as sources. API code never sets the flag.
CREATE POLICY memories_kg_worker_read ON memories FOR SELECT USING (xg_kg_worker());
CREATE POLICY kg_sources_kg_worker_insert ON kg_sources FOR INSERT WITH CHECK (xg_kg_worker());

-- One row per sync run, for the status page and troubleshooting.
CREATE TABLE kg_sync_runs (
  id          bigserial PRIMARY KEY,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  backfilled  int NOT NULL DEFAULT 0, -- memories added to the graph that were missing from it
  reextracted int NOT NULL DEFAULT 0, -- sources extracted again (no LLM before, or an older extractor)
  retried     int NOT NULL DEFAULT 0, -- failed ("dead") events queued again
  error       text
);
