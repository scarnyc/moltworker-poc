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

## container_web_crawl
Crawl a web page using Crawl4AI with Browserbase anti-detection browsing. Supports 4 extraction modes. Requires Telegram approval before execution.
**Input:** url (string, required), mode (markdown|css_selector|regex|llm), css_schema (object), regex_patterns (object), llm_instruction (string), wait_for (string)
**Policy:** ask (HITL via Telegram, blocks up to 65s)

**Extraction modes:**
- `markdown` (default) — returns clean markdown of the page content
- `css_selector` — structured JSON extraction via CSS selectors. Provide `css_schema: { name, baseSelector, fields: [{name, selector, type, attribute?}] }`
- `regex` — pattern matching extraction. Provide `regex_patterns: { "label": "pattern" }`
- `llm` — LLM-based semantic extraction. Provide `llm_instruction: "Extract all product names and prices"`

**Examples:**
```
container_web_crawl url="https://docs.example.com/api" mode="markdown"
container_web_crawl url="https://shop.example.com" mode="css_selector" css_schema={"name":"products","baseSelector":".product","fields":[{"name":"title","selector":"h3","type":"text"},{"name":"price","selector":".price","type":"text"}]}
container_web_crawl url="https://example.com" mode="regex" regex_patterns={"emails":"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}"}
```

### Tips
- navigate and evaluate results are summarized by the Worker (large pages compressed)
- For repetitive web tasks (5+ similar operations), use batch_web_action instead
- click/fill/select return small confirmations — no summarization needed
