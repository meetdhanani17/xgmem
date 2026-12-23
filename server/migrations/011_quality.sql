-- Memory quality: duplicates are updated instead of piling up, and a repeated save counts as a
-- confirmation (src/dedupe.ts).
ALTER TABLE memories ADD COLUMN confirmed_at timestamptz; -- last time the same thing was saved again; NULL = only once
-- A duplicate merged into another memory by a person: kept (status 'superseded'), and can be separated again.
ALTER TABLE memories ADD COLUMN merged_into uuid REFERENCES memories ON DELETE SET NULL;
CREATE INDEX memories_merged ON memories (merged_into) WHERE merged_into IS NOT NULL;

-- Pairs a person said are not duplicates: never merged or suggested again.
CREATE TABLE memory_distinct (
  a          uuid NOT NULL REFERENCES memories ON DELETE CASCADE,
  b          uuid NOT NULL REFERENCES memories ON DELETE CASCADE,
  space_id   uuid NOT NULL REFERENCES memory_spaces ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (a, b),
  CHECK (a < b)
);
ALTER TABLE memory_distinct ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_distinct FORCE ROW LEVEL SECURITY;
CREATE POLICY memory_distinct_read ON memory_distinct FOR SELECT
  USING (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), false)));
CREATE POLICY memory_distinct_insert ON memory_distinct FOR INSERT
  WITH CHECK (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), true)));
CREATE POLICY memory_distinct_delete ON memory_distinct FOR DELETE
  USING (space_id IN (SELECT xg_spaces(xg_uid(), xg_org(), true)));
