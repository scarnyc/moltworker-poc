-- Migration 004: Add category and created_at columns to memory_entries
-- Supports memory lifecycle categories: briefing, chat, project, principle

ALTER TABLE memory_entries ADD COLUMN category TEXT DEFAULT 'project';
ALTER TABLE memory_entries ADD COLUMN created_at TEXT DEFAULT (datetime('now'));

CREATE INDEX idx_memory_category ON memory_entries(category);
CREATE INDEX idx_memory_source_category ON memory_entries(source, category);
