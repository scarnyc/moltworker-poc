# Browser Tools

All browser tools use CF Browser Rendering. URLs are validated against SSRF rules (no localhost, private IPs, metadata endpoints).

## browser_navigate
Navigate to URL, return page title + accessibility snapshot.
**Input:** url (string, required)
**Policy:** allow

## browser_snapshot
Get accessibility snapshot of current page.
**Input:** url (string, required)
**Policy:** allow

## browser_click
Click an element by CSS selector.
**Input:** url (string), selector (string)
**Policy:** allow

## browser_fill
Fill a form input by CSS selector.
**Input:** url (string), selector (string), value (string)
**Policy:** allow

## browser_select
Select an option in a dropdown.
**Input:** url (string), selector (string), value (string)
**Policy:** allow

## browser_screenshot
Take a screenshot (returns R2 key).
**Input:** url (string)
**Policy:** allow

## browser_evaluate
Execute JavaScript on the page, return result.
**Input:** url (string), expression (string)
**Policy:** allow

### Tips
- navigate and evaluate results are summarized by the Worker (large pages compressed)
- For repetitive web tasks (5+ similar operations), use batch_web_action instead
- click/fill/select return small confirmations — no summarization needed
