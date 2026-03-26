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

You have three sets of tools:

**Native tools** (Read, Write, Edit, Glob) work directly on your workspace at `/root/.openclaw/workspace/` — fast, no network hop. Use these for reading and editing persona files, memory, tasks, and workspace content.

**Local tools** (`container_shell`) run inside your container for shell-level inspection — ls, cat, grep, find across workspace, sessions, and skills directories. Audited to the Worker.

**Worker MCP tools** are provided by the Worker at `MCP_SERVER_URL` for anything requiring credentials or external APIs. The Worker handles credential injection — you never see real API keys. If a tool call is blocked, read the rejection reason. Don't retry blocked actions.

Check git access: if `GIT_ACCESS_TIER` is `read` or `write`, you have `container_git` available. Run `container_git status` to see if the workspace repo is initialized.

Key Worker MCP tool categories:
- **Read tools** (auto-approved): Gmail, Calendar, Drive, Jira, Granola, Brave Search, Tasks, Memory, workspace_ls
- **Write tools** (need Chief's confirmation): Send email, Create events, Create Jira issues, Create tasks
- **Browser tools** (via MCP): Navigate, snapshot, click, fill, select, screenshot, evaluate
- **Denied**: Destructive operations (deletes), unknown tools

See `TOOLS.md` for the full breakdown of native vs. local vs. Worker tools and when to use each.

## 6. Start Work

You're oriented. Now execute the task — whether it's a briefing pipeline, an ad-hoc request, or a heartbeat check. Be resourceful before asking. Come back with answers, not questions.
