# Google Tools

All Google tools use OAuth refresh tokens injected by Worker. Read tools use GOOGLE_REFRESH_TOKEN_READONLY, write tools use GOOGLE_REFRESH_TOKEN.

## google_gmail_list
List recent Gmail messages with metadata.
**Input:** query (string, optional), maxResults (number, optional)
**Policy:** allow

## google_gmail_read
Read a specific Gmail message by ID.
**Input:** messageId (string, required)
**Policy:** allow

## google_calendar_events
Get calendar events for a date range.
**Input:** calendarId (string), timeMin (string), timeMax (string), maxResults (number)
**Policy:** allow

## google_calendar_list
List available calendars.
**Input:** none
**Policy:** allow

## google_drive_list
List files in Google Drive.
**Input:** query (string, optional), maxResults (number, optional)
**Policy:** allow

## send_email
Send an email via Gmail.
**Input:** to (string), subject (string), body (string), cc (string, optional)
**Policy:** ask (requires HITL confirmation)

## create_calendar_event
Create a calendar event.
**Input:** calendarId, summary, start, end, description, attendees
**Policy:** ask (requires HITL confirmation)

### Shared Calendars

To see events from shared or team calendars:

1. Call `google_calendar_list` to discover all available calendars
2. Find the calendar's `id` (typically an email like `team@group.calendar.google.com`)
3. Pass that `id` as `calendarId` to `google_calendar_events` or `create_calendar_event`

When checking "any meetings today?", always list calendars first and check each one — don't assume primary has everything.

**Note:** Only calendars subscribed/added in the connected Google account will appear. Calendars with `freeBusyReader` access will only show busy/free slots.

### Time Anchoring
Before calling google_calendar_events or create_calendar_event, ALWAYS call
get_current_datetime first to get the real current date in America/New_York.
Never derive "today" or "tomorrow" from training data — read tools/datetime.md.
