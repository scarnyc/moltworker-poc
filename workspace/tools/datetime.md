# Date & Time

## get_current_datetime
Returns current date, time, day of week, and UTC offset in user's timezone.
**Input:** timezone (string, optional — default: America/New_York)
**Policy:** allow
**Output:** date, time, dayOfWeek, iso8601, utcOffset, epoch

### When to call
ALWAYS call this tool BEFORE any action involving:
- Calendar events (create_calendar_event, google_calendar_events)
- Scheduling (schedule_task)
- Email with time references ("tomorrow", "next week", "this Friday")
- Deadlines, reminders, or relative date expressions
- "Today", "tomorrow", "yesterday", "this week", "next Monday"

### Why
Your training data date is wrong. Never infer the current date from context.
The real date must come from this tool.

### Usage patterns
- Morning briefing: call first, use date for timeMin/timeMax on calendar queries
- Calendar creation: call first, compute correct ISO 8601 start/end from response
- Deadline evaluation: call first, compare against TASKS.md dates
- Schedule follow-up: call first, compute trigger_at from response
