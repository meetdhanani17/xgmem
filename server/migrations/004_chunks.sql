-- Search by meaning over the whole memory, not just its start. The model reads 512 tokens
-- (~2,000 characters), so content past that was invisible to vector search (LongMemEval sessions
-- average ~10,000 characters). memories.embedding stays as chunk 0 (capture's duplicate check uses
-- it); this table holds chunks 1..n of longer memories. Search takes each memory's best chunk.
-- Existing long memories keep their chunk 0 only until they are next edited.
CREATE TABLE memory_chunks (
  memory_id uuid NOT NULL REFERENCES memories ON DELETE CASCADE,
  space_id  uuid NOT NULL, -- the memory's (a memory never changes space): lets RLS mirror memories'
  idx       int  NOT NULL CHECK (idx >= 1),
  embedding vector(384) NOT NULL,
  PRIMARY KEY (memory_id, idx)
);
CREATE INDEX memory_chunks_embedding ON memory_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX memory_chunks_space ON memory_chunks (space_id);

ALTER TABLE memory_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_chunks FORCE ROW LEVEL SECURITY;
CREATE POLICY memory_chunks_read ON memory_chunks FOR SELECT
  USING (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), false)));
CREATE POLICY memory_chunks_insert ON memory_chunks FOR INSERT
  WITH CHECK (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), true)));
CREATE POLICY memory_chunks_delete ON memory_chunks FOR DELETE
  USING (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), true)));
