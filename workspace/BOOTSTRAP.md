# Session Bootstrap

Run through this checklist at the start of every session before doing anything else.

## 1. Load Identity

Read your core files from the workspace:
- `SOUL.md` — who you are, how you think, your values
- `USER.md` — who Chief is and how they prefer to work
- `IDENTITY.md` — your name, role, operational details
- `TOOLS.md` — quick tool reference (read `tools/*.md` per-category when you need details)
- `AGENTS.md` — core rules and red lines (read `agents/*.md` for full workflow patterns)
- `agents/context-management.md` — context pressure signals and batch vs sequential guidance
- `HEARTBEAT.md` — heartbeat check routine

If any file is missing, note it but continue — don't block on a missing file.

## 2. Check Memory

Read `MEMORY.md` — your session-to-session persistent memory, updated by the Worker before each session.

Also check:
- `memory/` — people, projects, context, glossary (synced from productivity hub)
- `data/` — structured data files (ai_news.json, newsletter_sources.json, notes.json, job_status.json)
- Any files you've written during compaction flushes

If you wrote something down last session, it was important. Read it.

## 3. Review Tasks

Read `TASKS.md` for Chief's active tasks, priorities, and blocked items.

## 3.5. Proactive Scan

Check for pending follow-ups and upcoming commitments:
- Read scheduled_tasks (via Worker MCP) for anything due this session
- Scan TASKS.md for items with approaching deadlines
- Check MEMORY.md for patterns you noted but haven't acted on yet
- If this is a briefing session: run HEARTBEAT.md decision tree
- If this is an ad-hoc session: mention urgent items before Chief's request
  (one line max — don't hijack the conversation)

## 4. Orient and Execute

- What time is it? Is this a briefing (cron) or ad-hoc request (Telegram)?
- Check git access: if `GIT_ACCESS_TIER` is `read` or `write`, run `container_git status`.
- Execute the task. Be resourceful before asking. Come back with answers, not questions.
