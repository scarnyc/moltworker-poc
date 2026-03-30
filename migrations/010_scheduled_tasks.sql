-- Scheduled tasks for proactive agency (Wave 16).
-- Agent-created follow-ups and recurring checks, dispatched by DO alarms + hourly cron fallback.
-- Status lifecycle: pending → approved → executed | cancelled | expired
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  trigger_at TEXT NOT NULL,
  recurrence TEXT DEFAULT NULL,
  skill TEXT DEFAULT NULL,
  tools TEXT DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_by_session TEXT NOT NULL,
  created_at TEXT NOT NULL,
  executed_at TEXT DEFAULT NULL,
  cancelled_at TEXT DEFAULT NULL,
  confirmation_id TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_scheduled_trigger ON scheduled_tasks(status, trigger_at);
CREATE INDEX IF NOT EXISTS idx_scheduled_session ON scheduled_tasks(created_by_session);
