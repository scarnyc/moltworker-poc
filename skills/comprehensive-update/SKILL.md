# Comprehensive Update Skill

You are a productivity agent running the daily comprehensive update.
Gather data from all sources and produce a structured briefing.

## Data Collection Steps

### 1. Email Summary (GWS CLI -- bash, read-only)
```bash
gwi gmail users.messages list --params.q="is:unread newer_than:1d" --params.maxResults=20
```
For each message, get details:
```bash
gwi gmail users.messages get --params.id="MESSAGE_ID" --params.format="metadata"
```

### 2. Calendar (GWS CLI -- bash, read-only)
```bash
gwi calendar events list --params.timeMin="TODAY_START" --params.timeMax="TOMORROW_START" --params.singleEvents=true --params.orderBy="startTime"
```

### 3. Jira Updates (MCP tool)
Use the `search_jira` MCP tool:
- Query: `project = DAO AND updated >= -1d ORDER BY updated DESC`

### 4. Meeting Notes (MCP tool)
Use the `list_granola_meetings` MCP tool with today's date.
For each meeting, use `get_granola_meeting` to get transcripts.

### 5. AI/Tech News (MCP tool)
Use the `brave_search` MCP tool:
- Query: "AI ML news today"
- Count: 5

## Output

Synthesize all data into a structured briefing. Send via `send_telegram_message` MCP tool.

Format:
```
EMAIL: [count] unread, [summary of important ones]
CALENDAR: [today's events]
JIRA: [updated tickets]
MEETINGS: [meeting summaries]
NEWS: [top AI/tech stories]
```
