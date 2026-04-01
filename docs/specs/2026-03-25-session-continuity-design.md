# Session Continuity — Cross-Container Conversation Context

**Date:** 2026-03-25
**Status:** Design approved
**Author:** Claude Opus 4.6 + Will (collaborative brainstorm)

## Problem Statement

Moltworker's fire-and-forget container model creates a fresh OpenClaw container for each Telegram message. The per-messageId session scheme fragments conversations — 28 messages in one day created 27 isolated sessions. OC sees only the current turn's `prompt.md` with no prior conversation context.

**Impact:** Multi-turn tasks fail. The newsletter signup task (2026-03-25) attempted 4 of N newsletters before the container's single turn ended. OC couldn't say "I'll continue with the rest" because there's no concept of "the rest."

**Root cause:** The Worker-side `resolveSessionId()` uses `messageId` for session identity, fighting OpenClaw's native `dmScope: "main"` model which collapses all DMs to one rolling session.

## Research Basis

- **OpenClaw community:** DM idle reset defaults to 240 min; session-memory hook doesn't fire on automatic resets (open bug); `dmScope: "main"` eliminates per-message fragmentation
- **LangChain:** SummaryBufferMemory pattern — recent turns verbatim, older summarized
- **LangGraph:** Checkpoint-based state replay with thread-keyed persistence
- **OpenAI Responses API:** `previous_response_id` chaining (platform-managed context)
- **Cloudflare DOs:** Session expiration pattern with alarm-based TTL and SQLite colocation

## Architecture

### Data Flow

```
Telegram msg → Worker → SessionDO.get(chatId)
  ├── Resolve session_id (3-tier)
  ├── Store user turn in DO SQLite
  ├── Reset 30-min summary alarm
  ├── Return recent turns for context injection
  └── Worker writes enriched prompt.md → spawns Container

Container done → callback → Worker → SessionDO
  ├── Store assistant turn in DO SQLite
  ├── Reset 30-min summary alarm
  └── Worker sends to Telegram

30-min silence → DO alarm fires
  ├── Read all turns from DO SQLite
  ├── Call Gemini Flash Lite for session summary
  ├── Archive turns to D1 session_turns (BEFORE clearing)
  ├── Write summary to D1 memory_entries (with session_id FK)
  └── Mark summary as "draft" (replaceable if session resumes)
```

### Session Identity Resolution (3-Tier)

```
Tier 1: Thread mode
  If Telegram message_thread_id present → tg-{chatId}-thread-{threadId}

Tier 2: Explicit reply
  If replyToMessageId present → look up parent session in DO SQLite
  If found → use parent session_id
  If not found (archived/expired) → FALL THROUGH to tier 3

Tier 3: Implicit continuation or new session
  Query DO: active session with last_activity_at within 240 min?
  If found → return existing session_id (sliding window resets on every turn)
  If not found → create new session_id = tg-{chatId}-{epoch}
```

**Stale reply fallback:** If tier 2 lookup returns nothing (parent session archived after 240-min idle), fall through to tier 3. Never orphan a turn or fail silently.

**First message:** CF auto-creates DOs on first `get()`. New session_id generated automatically.

### Dual Timer Design

| Timer | Duration | Purpose | Resets on |
|-------|----------|---------|-----------|
| Session continuity (DM) | 240 min | Same-session grouping (tier 3 resolution) | Every turn (sliding window) |
| Session continuity (thread) | Next 4am UTC | Thread-mode session reset | Every turn (recalculates next 4am) |
| Summary trigger | 30 min silence | Deferred summarization via DO alarm | Every turn |

**Thread mode reset invariant:** Thread sessions reset daily at 4am, but this is implemented via a **DO alarm set for the next 4am boundary** — NOT via the cron job. When a thread session is created or updated, the DO calculates `next4am = next occurrence of 04:00 UTC` and sets the alarm. This preserves the rule: **the DO alarm is the ONLY session-end trigger.** The daily cron only processes D1 archives; it never touches DO state.

Independent concerns:
- Session can have a summary generated (30 min silence) but still be "alive" (within 240 min)
- If user resumes: same session, existing summary treated as **draft** — replaced wholesale on next 30-min silence window
- Replacement is cheap: regenerate from all turns via Gemini Flash Lite

## SessionDO Design

New Durable Object class, one instance per chatId.

### DO-Local SQLite Schema

```sql
CREATE TABLE turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn_number INTEGER NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  message_id INTEGER,
  token_estimate INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(session_id, turn_number, role)
);

CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  summary_status TEXT DEFAULT 'none' CHECK(summary_status IN ('none', 'draft', 'archived')),
  turn_count INTEGER DEFAULT 0
);
```

### RPC Methods

| Method | Purpose |
|--------|---------|
| `addTurn(sessionId, role, content, messageId)` | Store turn in SQLite, reset alarm, update last_activity_at |
| `getActiveSession()` | Return session with last_activity_at within 240 min, or null |
| `lookupTurnSession(messageId)` | Find which session a Telegram messageId belongs to |
| `getContextForInjection(sessionId, maxTokens)` | Return recent turns formatted for prompt injection |
| `alarm()` | Summary trigger: read turns, call Gemini, archive to D1 |

### Alarm Handler

```
alarm():
  1. Find session that triggered this alarm
  2. Read all turns for this session from SQLite
  3. Generate summary via Gemini Flash Lite (Worker LLM proxy)
  4. Archive turns to D1 session_turns (BEFORE clearing — memory flush pattern)
  5. Write summary to D1 memory_entries (with session_id FK)
  6. Mark summary_status = 'draft' (replaceable if session resumes)
```

### DO Gotchas

- **Alarm in constructor trap:** Set alarms in `addTurn()` (fetch path), NEVER in constructor. Constructor runs before alarm handler on hibernation wake, which would extend TTL indefinitely.
- **deleteAll() compatibility:** Compat date 2026-03-15 > 2026-02-24, so `deleteAll()` also deletes alarms. Correct behavior.
- **No in-memory caching:** Persist to `ctx.storage.sql` immediately. DO can be evicted between messages.
- **Overload protection:** 28 msgs/day = ~1.2/hour, well under burst limits.

## Context Injection

Before writing `prompt.md` in `telegram-delegation.ts`:

1. Call `sessionDO.getContextForInjection(sessionId, 3000)` — returns recent turns
2. Format:
   ```
   ## Prior conversation
   **User:** {msg1}
   **V:** {response1}
   ...

   ## Current message
   {current_user_message}
   ```
3. Sliding window: recent turns verbatim, oldest truncated with `[earlier context omitted — N turns]`
4. Security: `filterCredentials()` + `scrubPii()` on all injected context (Invariants #1, #5, #10)
5. Token budget: `CONTEXT_MAX_TOKENS = 3000` (~12KB)

## D1 Archive Schema

### New table: session_turns

```sql
CREATE TABLE session_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn_number INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  token_estimate INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE(session_id, turn_number, role)
);
CREATE INDEX idx_session_turns_session ON session_turns(session_id);
CREATE INDEX idx_session_turns_created ON session_turns(created_at);
```

### Modified table: memory_entries

```sql
ALTER TABLE memory_entries ADD COLUMN session_id TEXT;
CREATE INDEX idx_memory_entries_session ON memory_entries(session_id);
```

Session_id links diary summaries to their source turns. Existing entries remain null (backward compatible).

## Session Maintenance

| Data | Location | Retention | Pruning mechanism |
|------|----------|-----------|-------------------|
| Hot turns (active session) | DO SQLite | Until session idle-resets (240 min) | DO clears on new session creation |
| Archived turns | D1 `session_turns` | 7 days | Consolidation cron prunes rows > 7d |
| Session summaries | D1 `memory_entries` | 30 days | Consolidation promotes patterns → prunes |
| Principles | R2 `workspace/MEMORY.md` | Permanent | Consolidation demotes stale items |

**OC config:** `maxEntries: 100` → `500` (prevents premature mid-session pruning).

**Daily cron (4am UTC) additions:**
- `DELETE FROM session_turns WHERE created_at < datetime('now', '-7 days')`
- Process `memory_entries` for pattern promotion (existing consolidation)
- Does NOT touch DO state or trigger session resets (alarm is the only session-end trigger)

## Security Invariants

| # | Concern | Mitigation |
|---|---------|------------|
| 1 | Credentials in prior responses | `filterCredentials()` on all injected context |
| 2 | Audit logging | Every turn archived to D1 with session_id |
| 4 | Memory size caps | `CONTEXT_MAX_TOKENS` cap, `validateMemoryWrite()` on D1 writes |
| 5 | Credentials in memory | `scrubPii()` + `filterCredentials()` before D1 persistence |
| 10 | PII in context | `scrubPii()` on injected context |
| 13 | Injection in prior results | Prior results already scanned; trust-level delimiters preserved |

## Files

### New
| File | Purpose |
|------|---------|
| `src/session/session-do.ts` | SessionDO class: SQLite schema, RPC methods, alarm handler |
| `src/session/context-injection.ts` | `formatContextForInjection()`: sliding window, token budget, scrubbing |
| `migrations/005_session_turns.sql` | D1 migration: session_turns table + memory_entries session_id column |
| `test/unit/session-do.test.ts` | SessionDO tests |
| `test/unit/context-injection.test.ts` | Context injection tests |

### Modified
| File | Change |
|------|--------|
| `src/handlers/telegram-delegation.ts` | SessionDO.addTurn + getContextForInjection before prompt write |
| `src/handlers/telegram-webhook.ts` | Extract thread_id from Telegram payload |
| `src/handlers/delegation-callback.ts` | SessionDO.addTurn for assistant response |
| `src/worker.ts` | Register SessionDO binding |
| `wrangler.toml` | Add SessionDO durable_objects binding + migration |
| `container/config/.openclaw/openclaw.json` | maxEntries: 100 → 500 |

## Verification

```bash
pnpm test
pnpm typecheck
pnpm lint
npx wrangler d1 migrations apply moltworker-db
```

**E2E after deploy:**
1. "My favorite color is blue" → OC responds
2. New message (no reply), 1 min later: "What's my favorite color?" → OC knows "blue" (same session)
3. Wait 31 min → D1 has session summary (alarm fired)
4. Reply to OC's first response: "Actually, make that green" → same session, summary regenerated
5. New message after 4+ hours: "What's my favorite color?" → OC doesn't know (new session)
