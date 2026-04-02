-- MOL-8: Interactive Kanban board with priority columns.
-- Drop deprecated GTD-style tasks table (migration 002, never used in application code).

DROP TABLE IF EXISTS tasks;
DROP INDEX IF EXISTS idx_tasks_section;
DROP INDEX IF EXISTS idx_tasks_updated;

-- Kanban board tasks with priority columns + Done
CREATE TABLE IF NOT EXISTS board_tasks (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  title      TEXT NOT NULL,
  body       TEXT DEFAULT '',
  "column"   TEXT NOT NULL CHECK ("column" IN ('critical','high','medium','low','someday','done')),
  position   REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  done_at    TEXT,
  tags       TEXT DEFAULT '[]',
  source     TEXT DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_tasks_column ON board_tasks("column", position);
CREATE INDEX IF NOT EXISTS idx_board_tasks_updated ON board_tasks(updated_at DESC);
