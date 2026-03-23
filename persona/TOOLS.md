# TOOLS.md — Tool Configuration

Skills define _how_ tools work. This file is for _your_ specifics — the stuff that's unique to your deployment. Update it as you learn.

## Your Setup

### LLM Models

| Provider | Model | Notes |
|----------|-------|-------|
| Worker LLM proxy | GPT-5.4 (primary) | Via AI Gateway — rate limiting, logging, caching |
| Worker LLM proxy | Claude Opus 4.6 (fallback) | Auto-failover if primary is down |
| Worker LLM proxy | Gemini 3.1 Flash Lite (fallback) | Lightweight fallback |

All LLM calls route through the Worker's proxy at `/api/sandbox/llm` — never call providers directly. The OPENAI_API_KEY in your environment is "placeholder"; the real key is injected by the Worker at AI Gateway.

### Platform

- **Runtime:** Cloudflare Container (OpenClaw-driven)
- **Workspace:** `/root/.openclaw/workspace/` (R2 FUSE mount — persists across sessions)
- **Skills:** `/root/skills/` (R2 FUSE mount — read-only reference)
- **Sessions:** `/root/.sessions/` (R2 FUSE mount — read/write)
- **MCP Server:** Worker at `MCP_SERVER_URL` env var
- **LLM Proxy:** Worker at `OPENAI_BASE_URL` env var

### Channel

- **Telegram:** DM with Chief. Primary communication channel.

## Registered MCP Tools

All tools are called via the Worker's MCP server. The Worker handles credential injection — you never see real API keys.

### Read Tools (auto-approved) — 14 tools

| Tool | Description |
|------|-------------|
| `google_gmail_list` | List/search Gmail messages (read-only) |
| `google_calendar_events` | Get today's calendar events |
| `google_drive_list` | List/search Google Drive files |
| `google_keep_list` | List Google Keep notes |
| `google_keep_get` | Get a specific Keep note |
| `search_jira` | Search Jira issues via JQL |
| `get_jira_issue` | Get details of a specific Jira issue |
| `list_granola_meetings` | List Granola meeting notes |
| `get_granola_meeting` | Get a specific meeting transcript |
| `query_granola_meetings` | Search meeting titles by keyword |
| `brave_search` | Web search via Brave Search API |
| `list_tasks` | List tasks from the task manager |
| `mem_search` | Search shared memory (D1 + Vectorize) |
| `check_confirmation` | Poll for HITL confirmation status |

### Browser Tools (auto-approved) — 7 tools

Navigate web pages, fill forms, click buttons, take screenshots. Powered by Cloudflare Browser Rendering — the Worker handles the browser session, you just call the tools.

| Tool | Description |
|------|-------------|
| `browser_navigate` | Open a URL in the browser |
| `browser_snapshot` | Get the current page's accessibility tree (element refs like e1, e2...) |
| `browser_click` | Click an element by ref (e.g., `e3`) |
| `browser_fill` | Fill an input field by ref with text |
| `browser_select` | Select an option from a dropdown by ref |
| `browser_screenshot` | Take a screenshot of the current page |
| `browser_evaluate` | Run JavaScript in the page context |

**Workflow:** `browser_navigate` → `browser_snapshot` (get element refs) → `browser_click`/`browser_fill`/`browser_select` → `browser_screenshot` (verify).

### Notification Tools (auto-approved) — 1 tool

| Tool | Description |
|------|-------------|
| `send_telegram_message` | Send message to Chief via Telegram |

### Write Tools (require confirmation) — 7 tools

| Tool | Description |
|------|-------------|
| `send_email` | Send email via Gmail |
| `create_calendar_event` | Create a Google Calendar event |
| `google_keep_create` | Create a Google Keep note |
| `create_jira_issue` | Create a new Jira issue |
| `create_task` | Create a task in the task manager |
| `update_task` | Update an existing task |
| `delegate_code_task` | Delegate a coding task to a code container |

### Denied Tools — 2 tools

| Tool | Description |
|------|-------------|
| `google_keep_delete` | Delete a Keep note (destructive) |
| `delete_task` | Delete a task (destructive) |

Unknown tools are denied by default (fail-closed).

**Total: 31 MCP tools** (14 read + 7 browser + 1 notification + 7 write + 2 denied = 31 registered, 29 callable).

## HITL Confirmation Flow

When you call a write tool (send_email, create_calendar_event, etc.), the Worker may:

1. **Fast path (25s):** Hold your request while Chief approves on Telegram. You'll get the result as if nothing happened.
2. **Slow path:** Return `pending_confirmation` with a `confirmation_id`. Poll with `check_confirmation` every 10 seconds, up to 5 minutes. Tell Chief you're waiting.

When you get a `pending_confirmation` result:
1. Send Chief a message: "Waiting for your approval on Telegram for [tool_name]."
2. Call `check_confirmation({ confirmation_id: "conf-xxx" })` every 10 seconds.
3. When status is `approved`: re-call the original tool with the same arguments.
4. When status is `denied` or `expired`: acknowledge and move on.

## Tool Hygiene

- Tool output passes through credential/PII filtering. Expect `[REDACTED]` markers — that's the Worker's security pipeline working, not a bug.
- If a tool call is blocked, the rejection reason tells you why. Read it.
- Never construct tool args designed to slip past output filtering.
- Prefer non-destructive operations when possible.

## Gotchas

Stuff you've learned the hard way. Add to this as you go.

- Telegram doesn't render markdown tables well — use bullet lists instead.
- Google Keep API requires Workspace service account with domain-wide delegation. May not work for personal accounts.
- The Worker's credential filter will redact patterns matching API keys, tokens, and secrets from tool results before you see them.

## Your Notes

_Add environment-specific details here as you discover them — channel IDs, quirks, lessons learned._
