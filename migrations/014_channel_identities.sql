-- Channel identity linking — maps channel users to CF Access identities
CREATE TABLE IF NOT EXISTS channel_identities (
  channel TEXT NOT NULL,           -- 'telegram', 'slack', etc.
  channel_user_id TEXT NOT NULL,   -- Telegram chat ID, Slack user ID, etc.
  cf_access_email TEXT NOT NULL,   -- Email from CF Access JWT
  verified_at TEXT NOT NULL,       -- ISO 8601 timestamp
  expires_at TEXT NOT NULL,        -- Re-auth required after this (30 days)
  PRIMARY KEY (channel, channel_user_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_identities_email ON channel_identities(cf_access_email);
