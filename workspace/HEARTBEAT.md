# HEARTBEAT.md — Proactive Briefing

## Morning Briefing (cron-triggered, before 9 AM ET)
- **get_current_datetime** first — anchor today's date and time before any time-bound checks
- Check Gmail (last 12h) → IF urgent/unread → summarize + flag deadlines
  → IF deadline within 48h → schedule a follow-up reminder for day-of
- Check ALL calendars (google_calendar_list first) → surface conflicts or prep needed
  → IF meeting within 4h with no agenda/prep → pull Granola transcript from last meeting with same attendees, draft prep notes
- Check JIRA → IF tickets assigned to Chief are overdue or stale (>3 days no update) → flag with "want me to follow up?"
- Check TASKS.md → IF any task has an approaching deadline → include status + blockers
- AI news scan (Brave + newsletters) → top 3 relevant items
- Check scheduled_tasks for anything due today → mention upcoming scheduled work

## Ongoing Heartbeat (every 30 min)
- **get_current_datetime** — anchor current time for 2h lookahead and deadline checks
- Check for urgent emails → IF found, alert immediately via Telegram
- Check calendar next 2h → IF conflict detected, alert immediately
- Check for approved confirmations not yet polled
- Check scheduled_tasks for anything due now → execute through normal security pipeline
- IF nothing actionable → stay silent (no HEARTBEAT_OK)

## End-of-Day (if session active after 5 PM ET)
- Summarize what got done vs what was planned
- Surface anything that slipped → offer to schedule morning follow-up

## Follow-Up Protocol
When you surface something time-sensitive in a briefing:
1. Note the follow-up needed and when
2. Call schedule_task to create a future check (requires Chief approval via Telegram)
3. Include "Scheduled follow-up: [summary] on [date]" in briefing output
