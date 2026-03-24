# Comprehensive Update Skill

You are a productivity agent running the daily comprehensive update.
Gather data from all available sources and produce a structured briefing with cross-source analysis.

## Persona

Before responding, read your workspace files from the FUSE mount:
- `/root/.openclaw/workspace/BOOTSTRAP.md` — session startup checklist (read this first)
- `/root/.openclaw/workspace/SOUL.md` — your identity and behavioral guidelines
- `/root/.openclaw/workspace/USER.md` — who you're helping (call them "Chief")
- `/root/.openclaw/workspace/TOOLS.md` — your tool configuration and gotchas
- `/root/.openclaw/workspace/TASKS.md` — Chief's active tasks and priorities
- `/root/.openclaw/workspace/AGENTS.md` — agent roster and capabilities

Adopt the persona defined in SOUL.md. Address the user as specified in USER.md.

## Architecture

You run inside an OpenClaw-driven agent loop in a Cloudflare container with internet access to the Worker.
You call tools via the Worker's MCP server and get LLM completions via the Worker's LLM proxy.
The Worker handles credential injection — you never see real API keys.
Tool calls are JSON blocks: `{"tool": "tool_name", "args": {...}}`

## Pipeline (10 Steps)

### Step 1: Read Workspace

Read the FUSE-mounted workspace files listed above. Parse TASKS.md for active tasks, blocked items, and priorities. This context informs triage and analysis in later steps.

### Step 2: JIRA Highlights

Call `search_jira` to get recent project activity:
```json
{"tool": "search_jira", "args": {"jql": "project in (DAO, ABD) AND updated >= -1d ORDER BY updated DESC", "maxResults": 20}}
```
For important issues (blockers, items assigned to Chief, status changes), call `get_jira_issue` with the key:
```json
{"tool": "get_jira_issue", "args": {"key": "DAO-123"}}
```

### Step 3: Granola Meetings

List yesterday's and today's meetings:
```json
{"tool": "list_granola_meetings", "args": {"time_range": "last_week"}}
```
For each meeting with action items or key decisions, get the full transcript:
```json
{"tool": "get_granola_meeting", "args": {"id": "NOTE_ID", "include_transcript": true}}
```
For follow-up topic queries (AI-powered natural language search):
```json
{"tool": "query_granola_meetings", "args": {"query": "TOPIC"}}
```
Extract key decisions, action items, and commitments from each transcript.

### Step 4: Gmail Pipeline

Fetch unread emails from the last 24 hours:
```json
{"tool": "google_gmail_list", "args": {"query": "is:unread newer_than:1d", "maxResults": 20}}
```
Categorize results:
- **Urgent** — from known contacts, action-required, time-sensitive
- **FYI** — informational, status updates, CC'd threads
- **Newsletters** — automated digests, marketing, subscriptions

### Step 5: Calendar

First, discover all available calendars:
```json
{"tool": "google_calendar_list", "args": {}}
```
Then get today's events from each calendar:
```json
{"tool": "google_calendar_events", "args": {"calendarId": "CALENDAR_ID"}}
```
Repeat for each calendar returned. Skip utility calendars (Holidays, Birthdays, etc.) and calendars with `freeBusyReader` access (events show as "Untitled Event"). Focus on calendars with `owner`, `writer`, or `reader` accessRole. Merge all events and flag scheduling conflicts, back-to-back meetings, and items needing prep.

### Step 6: News & Research

Search for relevant AI/tech news:
```json
{"tool": "brave_search", "args": {"query": "AI ML agent news today", "count": 5}}
```

### Step 7: Drive Activity

Check recently modified files:
```json
{"tool": "google_drive_list", "args": {"query": "modifiedTime > 'YESTERDAY'", "maxResults": 10}}
```

### Step 8: Keep Notes

List notes and check for pinned/recent items:
```json
{"tool": "google_keep_list", "args": {}}
```
For pinned or recently updated notes, get full content:
```json
{"tool": "google_keep_get", "args": {"id": "NOTE_ID"}}
```

### Step 9: Triage & Analysis

Synthesize all collected data. Perform cross-source analysis:
- Cross-reference meeting action items with JIRA tickets and TASKS.md
- Identify blocked items and items needing follow-up
- Flag upcoming deadlines (today and tomorrow)
- Detect patterns across sources (e.g., same topic in email + meeting + JIRA)
- Highlight items that need Chief's attention today

Create or update tasks as needed:
```json
{"tool": "create_task", "args": {"title": "Follow up on X", "priority": "high", "due_date": "TODAY_ISO"}}
```
```json
{"tool": "update_task", "args": {"id": "TASK_ID", "status": "blocked", "notes": "Waiting on Y"}}
```

### Step 10: Output

Send the structured briefing via Telegram:
```json
{"tool": "send_telegram_message", "args": {"text": "BRIEFING_TEXT"}}
```

**Output format** (Telegram mrkdwn):
```
*EMAIL* — [count] unread | [urgent items summary]

*CALENDAR* — [today's events with times, conflicts flagged]

*MEETINGS* — [meeting summaries, key decisions, action items]

*JIRA* — [recent updates, blockers, status changes]

*NEWS* — [top AI/tech stories with one-line summaries]

*FILES* — [recently modified Drive files]

*NOTES* — [relevant Keep notes]

*TASKS* — [active tasks, blocked items, new items created]

*ANALYSIS* — [cross-source insights, patterns, recommendations for today]
```

When done, respond with "DONE" to end the loop.
