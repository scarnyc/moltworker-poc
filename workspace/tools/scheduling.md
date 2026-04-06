# Scheduling & Proactive Follow-Up Tools

4 tools for scheduling future tasks + 1 skill for executing follow-up checks.

## Tools

### schedule_task
Schedule a future follow-up or recurring check. Requires Chief's Telegram approval.
- Input: `{ summary (string, max 500), trigger_at (ISO 8601 UTC), recurrence? ("once"|"daily"|"weekly"), skill? (string), tools? (string[]) }`
- Policy: ask (HITL)
- Budget: 5 per session
- Caps: max 10 active tasks globally, max 7 days in future

### list_scheduled_tasks
List all active scheduled tasks (pending + approved) with trigger times and recurrence.
- Input: `{}` (no args)
- Policy: allow (read-only)

### cancel_scheduled_task
Cancel a pending or approved scheduled task.
- Input: `{ task_id (string) }`
- Policy: allow

### set_proactive_mode
Pause or resume Worker-level proactive alerts and quick-scan container sessions. Does not affect scheduled task dispatch or reconciliation.
- Input: `{ mode ("active" | "paused") }`
- Policy: allow
- Use `"paused"` when Chief asks you to stop proactive updates
- Use `"active"` to resume them
- Paused mode auto-expires after 24 hours

## Proactive-Check Skill

When scheduling follow-ups, use `skill: "proactive-check"` to run a lightweight check:
- The skill reads workspace files, executes the specific check from the summary, reports via Telegram only if actionable, and optionally re-schedules.
- Tool whitelist: search_jira, get_jira_issue, get_jira_board, google_gmail_list, google_calendar_events, google_calendar_list, list_granola_meetings, brave_search, send_telegram_message, schedule_task, list_scheduled_tasks, cancel_scheduled_task, set_proactive_mode, list_board_tasks, mem_search, mem_observe

## Examples

"Follow up on MOL-42 tomorrow" →
```
schedule_task({ summary: "Check if MOL-42 has been updated since yesterday", trigger_at: "2026-04-06T14:00:00Z", skill: "proactive-check" })
```

"Check Jira every day at 2 PM" →
```
schedule_task({ summary: "Afternoon scan: check Jira for stale tickets, calendar for conflicts", trigger_at: "2026-04-06T18:00:00Z", recurrence: "daily", skill: "proactive-check" })
```

"Cancel a scheduled task" →
```
cancel_scheduled_task({ task_id: "sched-abc123" })
```

## Key Rules
- ALWAYS call get_current_datetime before scheduling (never guess dates)
- ALWAYS call list_scheduled_tasks first to avoid duplicates
- schedule_task cannot include itself in the tools array (recursion prevention)
- Recurring tasks require re-approval from Chief each cycle
