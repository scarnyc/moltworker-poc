# Communication Tools

## Jira
### search_jira
Search Jira issues using JQL.
**Input:** jql (string), maxResults (number, optional)
**Policy:** allow

### get_jira_issue
Get full details of a Jira issue (summarized by Worker for large issues).
**Input:** issueKey (string)
**Policy:** allow

### create_jira_issue
Create a new Jira issue.
**Input:** project, summary, description, issueType, priority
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
