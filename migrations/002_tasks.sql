CREATE TABLE IF NOT EXISTS tasks (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  section    TEXT NOT NULL CHECK (section IN ('active', 'waiting_on', 'someday', 'done')),
  text       TEXT NOT NULL,
  priority   INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  done_at    TEXT,
  metadata   TEXT DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_tasks_section ON tasks(section);
CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC);
