-- sessions: interactive follow-up session tracking
CREATE TABLE IF NOT EXISTS sessions (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL,
  briefing_date    TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at       TEXT NOT NULL,
  conversation     TEXT NOT NULL DEFAULT '[]',
  briefing_summary TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- audit_log: append-only audit log (Invariant #2, #7)
-- prev_hash + entry_hash form a SHA-256 hash chain for tamper evidence
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  TEXT NOT NULL,
  timestamp   TEXT NOT NULL DEFAULT (datetime('now')),
  action      TEXT NOT NULL,
  actor       TEXT NOT NULL,
  details     TEXT NOT NULL DEFAULT '{}',
  prev_hash   TEXT,
  entry_hash  TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_request ON audit_log(request_id);

-- credentials_meta: credential binding metadata (not the secrets themselves)
CREATE TABLE IF NOT EXISTS credentials_meta (
  service       TEXT PRIMARY KEY,
  bound_domains TEXT NOT NULL,
  placeholder   TEXT NOT NULL,
  auth_type     TEXT NOT NULL,
  last_used     TEXT,
  notes         TEXT DEFAULT ''
);

-- pending_confirmations: HITL confirmation tracking for Telegram-based approvals
CREATE TABLE IF NOT EXISTS pending_confirmations (
  id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  request_id  TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  tool_name   TEXT NOT NULL,
  tool_args   TEXT NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  resolved_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_confirmations_status ON pending_confirmations(status, created_at);
CREATE INDEX IF NOT EXISTS idx_confirmations_session ON pending_confirmations(session_id);
