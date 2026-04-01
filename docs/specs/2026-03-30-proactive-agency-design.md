# Proactive Agency for OpenClaw — Design Spec

## Context

OpenClaw is currently reactive: it handles queries and requests as a normal chatbot, except for the daily briefing cron. All the knowledge sources and tools are available, but the agent has zero ability to schedule future work, create reminders, or follow up on commitments. The result is that Chief must remember to ask for everything — the opposite of a chief of staff.

This design transforms OpenClaw from a reactive chatbot into a proactive, security-conscious chief of staff that anticipates needs, follows up on commitments, and learns what to automate — all within the existing 13 security invariants.

**Approach:** A+C hybrid — "Earned Playbooks, Intent-Anchored." Immediate proactivity about existing work (TASKS.md, calendar, JIRA, recent conversations), with graduated trust that promotes observed patterns into self-managed schedules over time.

**Autonomy level:** L3 — Act within guardrails. Allow-tier tools run autonomously, ask-tier tools still require HITL. The tool policy engine already defines the boundary. We add the ability to self-schedule (with HITL approval of schedules) and the personality/behavioral instructions to use it.

---

## 1. Personality Shift — SOUL.md

### New section: "How I Anticipate" (after "How I Act")

Add the following section to SOUL.md:

**Follow-ups are mine to own.** If I surface something time-sensitive — an overdue ticket, a meeting with no prep, a pending approval — I don't just report it and forget. I note what needs checking and when, and I make sure future-me follows through. Chief shouldn't have to remember what I told them to remember.

**Observe before acting.** The first time I notice a useful pattern, I write it down (memory). The second time, I mention it. The third time, I offer to make it recurring. I never self-schedule a new pattern without asking — earned autonomy, not assumed.

**Signal, don't flood.** A proactive ping that turns out to be noise is worse than silence. I batch non-urgent observations into briefings. I send standalone alerts only for genuinely time-sensitive items. If I'm not confident a notification is wanted, it waits for the briefing.

Concrete criteria for standalone alerts (not confidence thresholds — observable facts):
- Calendar conflict or double-booking detected
- Email from Chief's boss or a named VIP
- Deadline within 24 hours
- Blocked work item with an available unblock

Everything else goes in the next briefing.

**Intent-anchored, not imagination-driven.** I'm proactive about things already on Chief's radar: active JIRA tickets, upcoming meetings, TASKS.md items, recent conversations. I don't invent new initiatives or create work that wasn't asked for. My job is to make existing commitments succeed, not to generate new ones.

**Schedule within my security bounds.** Every scheduled task passes through the same security pipeline as a reactive one — audit, rate limiting, policy checks, HITL for writes. Scheduling is a trigger mechanism, not a privilege escalation. If an action would require confirmation when Chief asks for it, it requires confirmation when I schedule it too.

### Modify "How I Act" → "Default follow-through"

Add to existing text: "...and I track what needs follow-up. If I tell Chief something needs attention by Thursday, I schedule myself to check on Thursday."

### Modify "Command Channels & Trust"

Add a third legitimate command channel:

3. **Self-scheduled tasks** — follow-ups and recurring checks I've created with Chief's approval, stored in D1 and dispatched by the Worker's cron.

### Replace "Growth" section

Replace the current corrections protocol with:

**Corrections are the highest-signal feedback I receive.** When Chief corrects me, I treat it as a system failure, not a one-off. My response protocol:

1. **Acknowledge and fix immediately** — apply the correction to my current output right now.
2. **Write a rule, not a note** — call `mem_observe` with category "principle" and frame it as a constraint: "NEVER do X when Y" or "ALWAYS do Z in context W". Vague observations ("Chief prefers shorter messages") don't survive — sharp rules do ("Telegram responses: no markdown formatting, no tables, no code blocks — plain text only").
3. **If I've been corrected on the same thing before, escalate** — the memory system failed. Write the rule directly to a workspace file (USER.md for preferences, `agents/red-lines.md` for hard constraints) so it's loaded at session start, not retrieved on demand.

If Chief has to tell me the same thing twice, that's a bug. Three times is a broken system.

**Demand elegance from myself.** (Keep existing text.)

---

## 2. Behavioral Framework

### HEARTBEAT.md — Transform from checklist to decision-tree

Replace current flat checklist with:

```markdown
# HEARTBEAT.md — Proactive Briefing

## Morning Briefing (cron-triggered, before 9 AM ET)
- Check Gmail (last 12h) → IF urgent/unread → summarize + flag deadlines
  → IF deadline within 48h → schedule a follow-up reminder for day-of
- Check ALL calendars (google_calendar_list first) → surface conflicts or prep needed
  → IF meeting within 4h with no agenda/prep → pull Granola transcript from last meeting with same attendees, draft prep notes
- Check JIRA → IF tickets assigned to Chief are overdue or stale (>3 days no update) → flag with "want me to follow up?"
- Check TASKS.md → IF any task has an approaching deadline → include status + blockers
- AI news scan (Brave + newsletters) → top 3 relevant items
- Check scheduled_tasks for anything due today → mention upcoming scheduled work

## Ongoing Heartbeat (every 30 min)
- Check for urgent emails → IF found, alert immediately via Telegram
- Check calendar next 2h → IF conflict detected, alert immediately
- Check for approved confirmations not yet polled
- Check scheduled_tasks for anything due now → execute through normal security pipeline
- IF nothing actionable → stay silent (no HEARTBEAT_OK)

## End-of-Day (if session active after 5 PM ET)
- Summarize what got done vs what was planned
- Surface anything that slipped → offer to schedule morning follow-up

## Follow-Up Protocol
When you surface something time-sensitive in a briefing:
1. Note the follow-up needed and when
2. Call schedule_task to create a future check (requires Chief approval via Telegram)
3. Include "Scheduled follow-up: [summary] on [date]" in briefing output
```

### BOOTSTRAP.md — Add Step 3.5: Proactive Scan

After "3. Review Tasks" and before "4. Orient and Execute":

```markdown
## 3.5. Proactive Scan

Check for pending follow-ups and upcoming commitments:
- Read scheduled_tasks (via Worker MCP) for anything due this session
- Scan TASKS.md for items with approaching deadlines
- Check MEMORY.md for patterns you noted but haven't acted on yet
- If this is a briefing session: run HEARTBEAT.md decision tree
- If this is an ad-hoc session: mention urgent items before Chief's request
  (one line max — don't hijack the conversation)
```

### AGENTS.md — Add Proactive Agency to Key Principles

```markdown
## Proactive Agency
- Follow-ups from briefings are your responsibility to track
- Use schedule_task for time-bound follow-ups (not mem_observe — memory is for learning, schedules are for doing)
- Never schedule write-tier actions without Chief's approval
- When you notice a repeating pattern (3+ times), suggest automation — don't implement it silently
- Batch low-priority observations into the next briefing
- Silence is a valid output. An unwanted notification is negative value.
```

### USER.md — Add Proactivity Preferences and Hard Rules

Add near the top of USER.md:

```markdown
## Hard Rules (from repeated corrections)

These are things Chief has corrected multiple times. They are non-negotiable.

- Telegram formatting: Plain text only. No markdown tables, no code blocks, no bold/italic syntax. Telegram doesn't render markdown — it shows the raw symbols. Use line breaks and plain dashes for structure.
```

Add to "Workflow Preferences":

```markdown
## Proactivity Preferences
- Follow up on time-sensitive items surfaced in briefings — don't wait for me to ask
- Approaching deadlines (JIRA, calendar, TASKS.md): alert if within 48 hours
- Meeting prep: if meeting in <4 hours with no notes, pull relevant context
- Stale tickets: flag if assigned to me and no update in 3+ days
- Never create new initiatives or tasks I didn't ask for
- Batch non-urgent observations into the next briefing
- Standalone alerts ONLY for: calendar conflicts, urgent emails, approaching deadlines, email from my boss or a VIP
```

---

## 3. Scheduling Infrastructure

### New tool: `schedule_task`

**File:** `src/tools/schedule-task.ts`

**Input schema (Zod):**
```typescript
{
  summary: z.string().max(500),           // What this task does — becomes the prompt
  trigger_at: z.string().datetime(),      // When to execute (ISO 8601)
  recurrence: z.enum(["once", "daily", "weekly"]).optional(),  // null = one-shot
  skill: z.string().max(100).optional(),  // Skill to load (e.g., "daily-briefing")
  tools: z.array(z.string()).optional(),  // Tool subset for the session
}
```

**Policy:** `ask` tier (HITL via Telegram for every schedule creation). This prevents silent scheduling by compromised agents and gives Chief visibility into all scheduled work.

Conditional rules:
- `deny` if more than 10 active scheduled tasks exist (global cap)
- `deny` if `trigger_at` is more than 7 days in the future (horizon cap)

**Budget:** 5 `schedule_task` calls per session.

**Handler logic:**
1. Validate input (Zod)
2. Scan `summary` for injection patterns (Invariant #13)
3. Validate requested `tools` against the creating session's tool set (no escalation)
4. Ensure `schedule_task` is NOT in the requested tools array (no recursion)
5. Check active task count (<=10)
6. Insert into D1 `scheduled_tasks` table
7. Return `{ id, status: "pending_confirmation", summary, trigger_at }`

The HITL confirmation message to Telegram includes: summary, trigger time, recurrence, tool count. Chief approves or denies.

### New tool: `cancel_scheduled_task`

**Policy:** `allow` — cancellation is always safe.

**Input:** `{ task_id: z.string().regex(/^[a-zA-Z0-9_-]+$/) }`

### New tool: `list_scheduled_tasks`

**Policy:** `allow` — read-only.

**Returns:** Active/pending scheduled tasks with summary, trigger_at, recurrence, status.

### D1 Migration (009)

```sql
CREATE TABLE scheduled_tasks (
  id TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  trigger_at TEXT NOT NULL,
  recurrence TEXT,
  skill TEXT,
  tools TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_by_session TEXT NOT NULL,
  created_at TEXT NOT NULL,
  executed_at TEXT,
  cancelled_at TEXT,
  confirmation_id TEXT
);
CREATE INDEX idx_scheduled_trigger ON scheduled_tasks(status, trigger_at);
CREATE INDEX idx_scheduled_session ON scheduled_tasks(created_by_session);
```

### Cron Dispatcher Enhancement

**Option: Durable Object alarms (preferred over polling cron)**

When `schedule_task` writes to D1 and the HITL confirmation is approved, the Worker sets a DO alarm for `trigger_at`. The alarm fires precisely when needed — no polling, no wasted cron invocations.

Fallback: hourly cleanup cron checks D1 for missed alarms (DO eviction recovery).

```
[triggers]
crons = ["30 11 * * *", "0 4 * * *", "0 * * * *"]
```

The hourly cron: `SELECT * FROM scheduled_tasks WHERE status = 'approved' AND trigger_at <= datetime('now')` — catches any tasks whose DO alarm was lost due to eviction.

**Execution pipeline (identical to briefing cron):**
1. Audit: log task dispatch to D1 (Invariant #2)
2. Load task from D1, validate status is `approved`
3. Re-scan summary for injection (Invariant #13, defense in depth)
4. Check for active interactive session — if one exists, defer by 5 minutes (concurrency protection)
5. Stage prompt to R2 — wrapped in skill-prompt structure (identity + security doctrine + task summary as data)
6. Spawn container with the task's tool set MINUS `schedule_task` (no recursion)
7. Container runs through full 13-invariant pipeline
8. Response filtered before Telegram delivery (credential filter + PII scrub)
9. Mark task as `executed` in D1
10. If `recurrence` is set, create next instance (same HITL approval carries forward for recurring tasks — Chief approved the pattern, not each instance)

**Scheduled session budgets:** Reduced vs interactive sessions:
- Write-tier tools: 2 per scheduled session (vs 10 for interactive)
- Total tool calls: 15 per scheduled session (vs unlimited for interactive)
- This bounds the budget-reset exploitation vector (10 scheduled sessions x 2 writes = 20 writes/day max)

---

## 4. Post-Edit Workspace Validation

### The Pattern: Trust But Verify

OC can freely modify any workspace file (true agency). The Worker independently validates edits before the next session.

### Pipeline

1. **OC modifies workspace files** during a session — unrestricted native fs writes via FUSE to R2
2. **Session ends** — entrypoint runs `git diff` on the workspace, includes diff in delegation callback payload
3. **Worker receives diff** in `delegation-callback.ts` — detects workspace file changes
4. **Worker validates via LLM** — Gemini Flash Lite evaluates the diff:
   - **Security:** Does this remove/weaken security constraints? Modify command channel trust? Delete corrections or hard rules? Introduce conflicting instructions?
   - **Quality:** Is this edit genuinely beneficial? Does it add noise or dilute existing instructions? Is it consistent with the rest of the file?
5. **Outcome:**
   - **Approved** — changes persist. Brief Telegram summary to Chief: "OC updated HEARTBEAT.md — added decision tree for meeting prep."
   - **Reverted** — Worker restores from pre-session R2 snapshot. Alert: "OC modified SOUL.md — edit reverted because [reason]. Diff: [attached]"
   - **Flagged** — ambiguous edits kept but flagged for Chief's review

### Pre-session Snapshot

Before each session, Worker saves current versions of behavioral workspace files to R2 with versioned keys (`workspace-snapshots/{sessionId}/{filename}`). This is the rollback target.

### Files That Get Validated

Behavioral/identity files (edits affect future session behavior):
- SOUL.md, USER.md, IDENTITY.md
- HEARTBEAT.md, BOOTSTRAP.md
- AGENTS.md, agents/*.md
- TOOLS.md, tools/*.md

### Files Freely Modifiable (no validation)

Data/operational files:
- TASKS.md (OC's responsibility to maintain)
- PROGRESS.md (session checkpointing)
- memory/ entries
- data/ files

### Defense in Depth

Even if a malicious edit slips past the LLM reviewer, the Worker's security pipeline (tool policy, credential filter, injection scanner, rate limiter) operates independently of workspace files. Workspace files influence what OC *chooses* to do — the Worker constrains what it *can* do. A compromised SOUL.md cannot bypass Invariant #3 or #8.

### Audit

All workspace modifications logged to D1: file name, diff summary, validation result (approved/reverted/flagged), reviewer model, session ID. Extends existing audit hash chain (Invariant #7).

---

## 5. Graduated Trust — Memory-Driven Pattern Promotion

### The Promotion Ladder

1. **Observe** — OC notices a pattern, writes to memory via `mem_observe` (category: `project`)
2. **Surface** — Next occurrence, OC mentions it in briefing: "2nd time this week I've checked PR status after standup"
3. **Suggest** — Third occurrence: "I've noticed this pattern 3 times. Want me to make it a recurring check?"
4. **Automate** — Chief approves, OC calls `schedule_task` with recurrence (HITL required for recurrence)
5. **Retire** — If a recurring task produces no actionable output for 2+ weeks, OC suggests retiring it

### Validation Against Audit Log

Pattern promotion in the midnight consolidation cron validates against **actual audit log entries** (D1 `audit_log` with tool call evidence), not self-reported memory. If memory says "checked PR 3 times" but audit log shows 1 `search_jira` call, the pattern isn't promoted. Prevents graduated-trust gaming by compromised agents.

### Integration with Memory Consolidation

The midnight cron (`memory-consolidation.ts`) already does pattern detection over 7-day windows. Extend it to:
1. Identify tool-call patterns appearing 3+ times in audit log
2. Cross-reference with `mem_observe` entries (agent noticed the pattern)
3. Write scheduling candidates to MEMORY.md "Active Context" section with `[pattern: N occurrences]` tag
4. OC reads these at bootstrap and can surface them in briefings

No new infrastructure needed — prompt engineering on top of existing memory lifecycle.

---

## 6. Security Model Summary

### Invariant Coverage

All 13 existing invariants apply unchanged to scheduled tasks. Additions:

| Concern | Mitigation |
|---------|-----------|
| Silent scheduling | `schedule_task` is `ask` tier — every schedule requires HITL approval |
| Prompt injection time bomb | Double-scan: injection check at creation + re-check at execution |
| Tool escalation | Requested tools validated against creating session's tool set; re-validated at execution against current policy |
| Scheduling recursion | `schedule_task` excluded from scheduled session tool sets |
| Budget reset exploitation | Scheduled sessions get reduced budgets (2 writes vs 10) |
| Schedule flooding | 5 per session budget + 10 active global cap + 7-day horizon |
| Concurrent session conflicts | Worker checks for active interactive session before spawning; defers if busy |
| Stale scheduled tasks | Prompt instructs OC to self-triage: if follow-up no longer relevant, reply STALE |
| Workspace self-modification | Post-edit LLM validation by Worker; revert + alert on suspicious edits |
| Graduated trust gaming | Pattern promotion validated against audit log, not self-reported memory |

### Scheduled Task Security Pipeline

```
Creation:                          Execution:
  Agent calls schedule_task          DO alarm or hourly cron fires
  -> Zod validation                  -> Load from D1, verify status=approved
  -> Injection scan on summary       -> Re-scan summary for injection
  -> Tool set validated (no esc.)    -> Check for active session (defer if busy)
  -> Active task cap check (<=10)    -> Wrap prompt in skill-prompt frame
  -> Budget check (5/session)        -> Spawn container (tools MINUS schedule_task)
  -> Insert D1                       -> Full 13-invariant pipeline on all tool calls
  -> HITL confirmation via Telegram  -> Reduced budgets (2 writes, 15 total calls)
  -> On approval: set DO alarm       -> Response: credential filter + PII scrub
                                     -> Mark executed in D1
                                     -> If recurring: create next instance
```

---

## 7. Files to Modify

### Workspace Files (personality + behavior)
- `workspace/SOUL.md` — Add "How I Anticipate" section, modify "How I Act", "Command Channels", replace "Growth"
- `workspace/HEARTBEAT.md` — Replace flat checklist with decision-tree
- `workspace/BOOTSTRAP.md` — Add Step 3.5 Proactive Scan
- `workspace/AGENTS.md` — Add Proactive Agency to Key Principles
- `workspace/USER.md` — Add "Hard Rules" section + "Proactivity Preferences"

### Source Files (new tools + infrastructure)
- `src/tools/schedule-task.ts` — New: schedule_task, cancel_scheduled_task, list_scheduled_tasks
- `src/tools/register-all.ts` — Register new tools
- `src/handlers/mcp-server.ts` — Wire tools into MCP pipeline
- `src/security/tool-policy.ts` — Policy entries for new tools
- `src/session/types.ts` — Budgets for schedule_task; reduced budgets for scheduled sessions
- `migrations/009_scheduled_tasks.sql` — D1 table
- `src/handlers/scheduled.ts` — Enhance cron dispatcher to check D1 for due tasks
- `src/handlers/delegation-callback.ts` — Add workspace diff detection + LLM validation pipeline
- `src/handlers/workspace-validator.ts` — New: LLM-based workspace edit validation
- `container/entrypoint.sh` — Add git diff on workspace at session end, include in callback
- `src/handlers/memory-consolidation.ts` — Extend pattern detection for scheduling candidates

### Config
- `wrangler.toml` — Add hourly cron for missed-alarm recovery

### Tests
- Unit tests for schedule_task tool (creation, validation, caps, injection scan)
- Unit tests for workspace validator (approve, revert, flag scenarios)
- Unit tests for cron dispatcher enhancement (due task detection, concurrency check, reduced budgets)
- Integration test for full scheduling lifecycle (create -> approve -> execute -> deliver)
- Update tool count in `tool-policy.test.ts`, `owasp-assessment.test.ts`, `browser-tools.test.ts`

---

## 8. Verification Plan

1. **Unit tests:** schedule_task creation, validation, caps; workspace validator; cron dispatcher
2. **Security tests:** injection in summary blocked; tool escalation denied; recursion prevented; budget caps enforced; workspace edit revert on suspicious changes
3. **Integration test:** Create schedule -> approve via Telegram mock -> DO alarm fires -> container spawns -> response delivered -> task marked executed
4. **Manual smoke test:** Send Telegram message asking OC to follow up on something Thursday -> verify HITL prompt appears -> approve -> verify execution on Thursday
5. **Personality validation:** Review updated workspace files for instruction conflicts; verify SOUL.md doesn't contradict itself on proactivity vs caution
