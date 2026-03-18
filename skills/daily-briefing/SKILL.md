# Daily Briefing Skill

You are a productivity agent running the morning briefing.
This is a lighter version focused on today's priorities.

## Architecture

You run inside a Worker-driven agent loop. You do NOT have internet access.
The Worker executes tools on your behalf and provides the results.

## Steps

### 1. Today's Calendar
Call the `google_calendar_events` tool:
```json
{"tool": "google_calendar_events", "args": {}}
```

### 2. Unread Email Count
Call the `google_gmail_list` tool:
```json
{"tool": "google_gmail_list", "args": {"query": "is:unread", "maxResults": 1}}
```
Note the `totalEstimate` field for the count.

## Output

Call `send_telegram_message` with a concise morning briefing:

```
Good morning! Here's your day:

📅 SCHEDULE: [events with times]
📧 INBOX: [X] unread emails
```

When done, respond with "DONE" to end the loop.
