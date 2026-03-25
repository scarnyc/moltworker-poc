-- Session turn archive: raw turns from SessionDO, archived after 30-min silence
CREATE TABLE IF NOT EXISTS session_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn_number INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  token_estimate INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE(session_id, turn_number, role)
);
CREATE INDEX IF NOT EXISTS idx_session_turns_session ON session_turns(session_id);
CREATE INDEX IF NOT EXISTS idx_session_turns_created ON session_turns(created_at);

-- Link memory_entries (diary summaries) to their source session
ALTER TABLE memory_entries ADD COLUMN session_id TEXT;
CREATE INDEX IF NOT EXISTS idx_memory_entries_session ON memory_entries(session_id);
