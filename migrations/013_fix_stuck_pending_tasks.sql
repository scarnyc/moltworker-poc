-- Fix in-flight scheduled tasks stuck as 'pending' due to bug where
-- scheduleTask() always inserted status='pending' even after HITL approval.
-- Tasks without a confirmation_id were created through the old buggy flow
-- (HITL already approved them). Tasks WITH a confirmation_id are recurring
-- re-insertions that need the re-approval mechanism.
UPDATE scheduled_tasks
SET status = 'approved'
WHERE status = 'pending'
  AND confirmation_id IS NULL;
