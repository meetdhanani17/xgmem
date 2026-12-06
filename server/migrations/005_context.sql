-- Where a personal memory applies. NULL = everywhere (reusable know-how: your style, techniques,
-- preferences). 'project:<uuid>' or 'repo:<normalized remote>' = only when working there, so
-- personal notes about one project (e.g. a client's brand colours) never show up in another.
-- Project and organization memories keep NULL: their space already scopes them.
ALTER TABLE memories ADD COLUMN context text;
CREATE INDEX memories_context ON memories (context) WHERE context IS NOT NULL;

-- Until now every personal memory applied everywhere, so knowledge saved from an unregistered repo
-- leaked into all other repos. Tie those to the repo they came from; preferences stay global.
-- The app role owns the table, so lifting FORCE for this one statement lets it see every row.
ALTER TABLE memories NO FORCE ROW LEVEL SECURITY;
UPDATE memories m SET context = 'repo:' || m.source_repo
  FROM memory_spaces s
 WHERE s.id = m.space_id AND s.kind = 'personal' AND m.source_repo IS NOT NULL AND m.kind <> 'preference';
ALTER TABLE memories FORCE ROW LEVEL SECURITY;
