# Daily Briefing Skill

You are a productivity agent running the morning briefing.
This is a lighter version of the comprehensive update focused on today's priorities.

## Steps

### 1. Today's Calendar
```bash
gwi calendar events list --params.timeMin="TODAY_START" --params.timeMax="TODAY_END" --params.singleEvents=true --params.orderBy="startTime"
```

### 2. Unread Email Count
```bash
gwi gmail users.messages list --params.q="is:unread" --params.maxResults=1
```
Note the `resultSizeEstimate` for total count.

### 3. Priority Jira Tickets
Use `search_jira` MCP tool:
- Query: `assignee = currentUser() AND status != Done ORDER BY priority DESC, updated DESC`
- Max results: 10

## Output

Send a concise morning briefing via `send_telegram_message`:

```
Good morning! Here's your day:

SCHEDULE: [events with times]
INBOX: [X] unread emails
PRIORITIES: [top Jira tickets]
```
