# batch_web_action

Execute a batch of web automation actions in sequence. The Worker handles all intermediate steps (search, navigate, fill, click) and returns only a summary. Intermediate results do NOT enter your context.

## When to Use
- Signing up for multiple newsletters/services
- Filling similar forms across many sites
- Collecting data from multiple pages
- Any task repeating the same web pattern 5+ times

## When NOT to Use
- Unique one-off web interactions (use individual browser tools)
- Tasks requiring different logic per target
- When you need to inspect intermediate results to decide next steps

## Input
- actions: array (max 20) of objects with:
  - search_query: Brave search query to find the target page
  - navigate_url: Direct URL if known (skips search)
  - fill_fields: Form fields to fill, e.g. { email: "user@example.com" }
  - click_selector: CSS selector for submit/action button
  - evaluate_script: JS to run on the page for custom automation
- default_email: Optional email for form fills

Each action must have either search_query or navigate_url.

## Output
```json
{
  "summary": "Processed 15 of 20 actions",
  "completed": [{ "name": "...", "url": "...", "status": "completed" }],
  "failed": [{ "name": "...", "url": "...", "reason": "..." }],
  "needs_confirmation": [{ "name": "...", "url": "...", "reason": "..." }]
}
```

## Policy
ask — requires HITL confirmation before execution.

## Example
"Sign me up for 15 newsletters" ->
  batch_web_action({ actions: [...15 items...], default_email: "user@example.com" })
NOT: 15x brave_search + 15x browser_navigate + 15x browser_fill (= 45+ results in context)
