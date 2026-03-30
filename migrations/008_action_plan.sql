-- Add plan_steps column for approval bundles (Wave 15)
-- When non-null, this confirmation represents a multi-step action plan.
-- The JSON array stores steps: [{ tool: string, args: object }]
ALTER TABLE pending_confirmations ADD COLUMN plan_steps TEXT DEFAULT NULL;
