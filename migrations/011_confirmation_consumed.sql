-- Add 'consumed' to pending_confirmations status CHECK constraint.
-- Used by container_openclaw_cli to mark approvals as consumed after execution
-- (defense-in-depth — prevents approval replay).
--
-- SQLite doesn't support ALTER CHECK directly. Since pending_confirmations data
-- is transient (5-min TTL), we recreate the table. D1 migrations run once.

-- Step 1: Create new table with updated CHECK constraint
CREATE TABLE IF NOT EXISTS pending_confirmations_v2 (
  id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  request_id  TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  tool_name   TEXT NOT NULL,
  tool_args   TEXT NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  resolved_by TEXT,
  result      TEXT DEFAULT NULL,
  plan_steps  TEXT DEFAULT NULL
);

-- Step 2: Copy existing data
INSERT INTO pending_confirmations_v2 (id, request_id, session_id, tool_name, tool_args, status, created_at, resolved_at, resolved_by, result, plan_steps)
  SELECT id, request_id, session_id, tool_name, tool_args, status, created_at, resolved_at, resolved_by, result, plan_steps
  FROM pending_confirmations;

-- Step 3: Drop old table and rename
DROP TABLE pending_confirmations;
ALTER TABLE pending_confirmations_v2 RENAME TO pending_confirmations;

-- Step 4: Recreate indexes
CREATE INDEX IF NOT EXISTS idx_confirmations_status ON pending_confirmations(status, created_at);
CREATE INDEX IF NOT EXISTS idx_confirmations_session ON pending_confirmations(session_id);
