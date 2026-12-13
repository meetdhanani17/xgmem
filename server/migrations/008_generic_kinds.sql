-- Generic memory kinds for any kind of team: person and task join note, fact, decision and
-- preference. convention and gotcha (the original engineering kinds) stay valid for existing data.
ALTER TABLE memories DROP CONSTRAINT memories_kind_check;
ALTER TABLE memories ADD CONSTRAINT memories_kind_check
  CHECK (kind IN ('note', 'fact', 'decision', 'preference', 'person', 'task', 'convention', 'gotcha'));
