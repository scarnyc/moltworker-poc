-- Soft-archive memory entries instead of deleting them.
-- archived_at = NULL means active; non-NULL means archived.
ALTER TABLE memory_entries ADD COLUMN archived_at TEXT;
CREATE INDEX idx_memory_archived ON memory_entries(archived_at);

-- Fix pre-existing bug: memory_fts_update trigger had 3 values for 4 columns
-- in the re-insert step (missing the column-list adjustment after delete command).
-- Only surfaced now because archived_at UPDATE is the first UPDATE on memory_entries.
DROP TRIGGER IF EXISTS memory_fts_update;
CREATE TRIGGER memory_fts_update AFTER UPDATE ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content);
  INSERT INTO memory_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
END;
