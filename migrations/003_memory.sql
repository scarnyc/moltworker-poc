-- memory_entries: shared long-term memory index (D1 + Vectorize)
-- Indexes OpenClaw R2 markdown files and Claude Code observations
-- for cross-agent hybrid search (FTS5 + Vectorize reciprocal rank fusion).
CREATE TABLE IF NOT EXISTS memory_entries (
  id              TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  source          TEXT NOT NULL CHECK (source IN ('openclaw', 'claude-code')),
  file_path       TEXT,
  title           TEXT NOT NULL,
  content         TEXT NOT NULL,
  content_hash    TEXT NOT NULL,
  indexed_at      TEXT NOT NULL DEFAULT (datetime('now')),
  source_modified TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_content_hash ON memory_entries(content_hash);
CREATE INDEX IF NOT EXISTS idx_memory_source ON memory_entries(source);
CREATE INDEX IF NOT EXISTS idx_memory_indexed ON memory_entries(indexed_at DESC);

-- memory_fts: FTS5 virtual table for full-text search over memory entries
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  title,
  content,
  content=memory_entries,
  content_rowid=rowid
);

-- Triggers to keep FTS5 in sync with memory_entries
CREATE TRIGGER IF NOT EXISTS memory_fts_insert AFTER INSERT ON memory_entries BEGIN
  INSERT INTO memory_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
END;

CREATE TRIGGER IF NOT EXISTS memory_fts_delete AFTER DELETE ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content);
END;

CREATE TRIGGER IF NOT EXISTS memory_fts_update AFTER UPDATE ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content);
  INSERT INTO memory_fts(memory_fts, rowid, title, content) VALUES (new.rowid, new.title, new.content);
END;

-- memory_stats: quota tracking per source
CREATE TABLE IF NOT EXISTS memory_stats (
  source      TEXT PRIMARY KEY CHECK (source IN ('openclaw', 'claude-code')),
  entry_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Seed stats rows
INSERT OR IGNORE INTO memory_stats (source) VALUES ('openclaw');
INSERT OR IGNORE INTO memory_stats (source) VALUES ('claude-code');
