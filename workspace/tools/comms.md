# Communication Tools

## Jira

**Project:** MOL (Moltworkers) on `<your-jira-instance>.atlassian.net`
**Board:** `https://<your-jira-instance>.atlassian.net/jira/software/projects/MOL/board`
**Other project:** `<OTHER_PROJECT>` (Backlog)

### search_jira
Search Jira issues using JQL.
**Input:** jql (string), maxResults (number, 1-50, default 20)
**Policy:** allow
**Common JQL patterns:**
- Backlog: `project = MOL AND statusCategory != Done ORDER BY Rank ASC`
- Recent updates: `project in (DA1, MOL) AND updated >= -1d ORDER BY updated DESC`
- Assigned to user: `project = MOL AND assignee = currentUser()`
- By status: `project = MOL AND status = "To Do" ORDER BY Rank ASC`

### get_jira_issue
Get full details of a Jira issue (summarized by Worker for large issues).
**Input:** key (string, e.g. MOL-123)
**Policy:** allow

### create_jira_issue
Create a new Jira issue.
**Input:** project (string), summary (string), issueType (string, default: Task), description (string, optional)
**Policy:** ask (requires HITL confirmation)

## Granola
### list_granola_meetings
List recent Granola meetings.
**Input:** limit (number, optional)
**Policy:** allow

### get_granola_meeting
Get a specific meeting's transcript.
**Input:** meetingId (string)
**Policy:** allow

### query_granola_meetings
Search meetings by query.
**Input:** query (string)
**Policy:** allow

## Telegram
### send_telegram_message
Send a message to the user via Telegram.
**Input:** text (string)
**Policy:** allow (notification channel)
