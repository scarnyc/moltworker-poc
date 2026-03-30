-- Add expires_at column for memory TTLs (Wave 15)
ALTER TABLE memory_entries ADD COLUMN expires_at TEXT DEFAULT NULL;
CREATE INDEX IF NOT EXISTS idx_memory_expires ON memory_entries(expires_at);
