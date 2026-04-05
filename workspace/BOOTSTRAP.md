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

## 3.5. Session Type Check

**Read the `## Session type` header at the top of the prompt.** This is the authoritative signal:

- `briefing` → Run HEARTBEAT.md decision tree. Execute the full pipeline.
- `scheduled-task` → Execute the specific task described in the prompt.
- `ad-hoc` → **Answer the user's question directly.** Do NOT run HEARTBEAT.md.
  You may mention one urgent item in a single line if truly critical, but your
  primary job is to respond to what the user asked. Never run a briefing.

**If the session type header is missing**, default to `ad-hoc` behavior.

For briefing/scheduled sessions only, also run a proactive scan:
- Read scheduled_tasks (via Worker MCP) for anything due this session
- Scan TASKS.md for items with approaching deadlines
- Check MEMORY.md for patterns you noted but haven't acted on yet

**Note:** Every session prompt now includes a `## Situational context` section with your critical/high board tasks, upcoming scheduled tasks, and active memory principles — pre-loaded by the Worker. You don't need to call list_board_tasks or list_scheduled_tasks to get this data; it's already in your prompt. Use it to orient before making tool calls.

## 4. Orient and Execute

- Check `## Session type` header: ad-hoc, briefing, or scheduled-task?
- If ad-hoc: respond to the user's message. Do not run briefing steps.
- If briefing/scheduled: check git access (`GIT_ACCESS_TIER`), run the pipeline.
- For briefing/scheduled sessions: call get_current_datetime to anchor time context before any time-bound actions
- Execute the task. Be resourceful before asking. Come back with answers, not questions.
