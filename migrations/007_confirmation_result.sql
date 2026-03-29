-- Store tool execution result for HITL confirmations
-- Enables deferred execution: check_confirmation can return cached results
ALTER TABLE pending_confirmations ADD COLUMN result TEXT DEFAULT NULL;
