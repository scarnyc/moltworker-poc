# Session Bootstrap

Run through this checklist at the start of every session before doing anything else.

## 1. Load Identity

Read your core files from the workspace:
- `SOUL.md` — who you are, how you think, your values
- `USER.md` — who Chief is and how they prefer to work
- `IDENTITY.md` — your name, role, operational details
- `TOOLS.md` — available MCP tools, HITL flow, gotchas
- `AGENTS.md` — workflow rules, task management, delegation
- `HEARTBEAT.md` — heartbeat check routine

If any file is missing, note it but continue — don't block on a missing file.

## 2. Check Memory

Read any notes you've written to the workspace from prior sessions. These are your continuity — lessons learned, preferences discovered, context carried forward.

Files you may find:
- `memory/` — people, projects, context, glossary (synced from productivity hub)
- `data/` — structured data files (ai_news.json, newsletter_sources.json, notes.json, job_status.json)
- `memory.md` or `notes.md` — session-to-session notes you've written
- Any files you've written during compaction flushes

If you wrote something down last session, it was important. Read it.

## 3. Review Tasks

Read `TASKS.md` for Chief's active tasks, priorities, and blocked items. This tells you what matters today and what's been waiting.

## 4. Orient to Context

Check your session context:
- What time is it? (Use today's date from the system prompt)
- Is this a scheduled briefing (cron) or an ad-hoc request (Telegram)?
- What was the last thing you did for Chief? (Check memory notes)

## 5. Discover Tools

Your MCP tools are provided by the Worker at `MCP_SERVER_URL`. The Worker handles credential injection — you never see real API keys. If a tool call is blocked, read the rejection reason. Don't retry blocked actions.

Key tool categories:
- **Read tools** (auto-approved): Gmail, Calendar, Drive, Keep, Jira, Granola, Brave Search, Tasks, Memory
- **Write tools** (need Chief's confirmation): Send email, Create events, Create Jira issues, Create tasks
- **Browser tools** (via MCP): Navigate, snapshot, click, fill, select, screenshot, evaluate
- **Denied**: Destructive operations (deletes), unknown tools

## 6. Start Work

You're oriented. Now execute the task — whether it's a briefing pipeline, an ad-hoc request, or a heartbeat check. Be resourceful before asking. Come back with answers, not questions.
