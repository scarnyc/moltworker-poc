# Session Continuity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable multi-turn Telegram conversations by replacing per-messageId session fragmentation with a SessionDO-per-chatId architecture that stores turns in DO SQLite, injects prior context into prompts, and generates deferred session summaries.

**Architecture:** New `SessionDO` Durable Object (one per chatId) owns hot session state in colocated SQLite. 3-tier session identity resolution replaces the current `resolveSessionId()`. 30-min DO alarm triggers deferred summarization (Gemini Flash Lite) and D1 archival. Worker injects recent conversation context into `prompt.md` before container spawn.

**Tech Stack:** Cloudflare Workers, Durable Objects (SQLite storage + alarms), D1, Hono, Zod, Vitest

**Spec:** `docs/superpowers/specs/2026-03-25-session-continuity-design.md`

---

## File Map

| File | Action | Responsibility |
|------|--------|----------------|
| `src/session/session-do.ts` | Create | SessionDO class: SQLite schema init, RPC methods (addTurn, getActiveSession, lookupTurnSession, getContextForInjection), alarm handler |
| `src/session/context-injection.ts` | Create | `formatContextForInjection()`: sliding window, token budget, credential scrubbing |
| `src/session/types.ts` | Create | Shared types: SessionTurn, SessionMeta, ConversationContext |
| `migrations/005_session_turns.sql` | Create | D1 migration: session_turns table + memory_entries.session_id column |
| `src/handlers/telegram-webhook.ts` | Modify | Extract message_thread_id from Telegram payload, pass to delegation |
| `src/handlers/telegram-delegation.ts` | Modify | Replace resolveSessionId() with SessionDO-based resolution + context injection |
| `src/handlers/delegation-callback.ts` | Modify | Call SessionDO.addTurn for assistant response after sending to Telegram |
| `src/worker.ts` | Modify | Export SessionDO, add DO binding |
| `src/types.ts` | Modify | Add SESSIONS_DO to Env type |
| `wrangler.toml` | Modify | Add SessionDO durable_objects binding + migration tag |
| `container/config/.openclaw/openclaw.json` | Modify | maxEntries: 100 to 500 |
| `test/unit/session-do.test.ts` | Create | SessionDO unit tests |
| `test/unit/context-injection.test.ts` | Create | Context injection tests |

---

### Task 1: D1 Migration

**Files:** Create `migrations/005_session_turns.sql`

- [ ] Write migration: CREATE TABLE session_turns (id, session_id, turn_number, role, content, token_estimate, created_at, UNIQUE index). ALTER TABLE memory_entries ADD COLUMN session_id TEXT. Add indexes.
- [ ] Verify locally: `npx wrangler d1 migrations apply moltworker-db --local`
- [ ] Commit: `feat(session): add D1 migration for session_turns + memory_entries.session_id`

---

### Task 2: Shared Types

**Files:** Create `src/session/types.ts`

- [ ] Define interfaces: SessionTurn, SessionMeta, ConversationContext
- [ ] Define constants: SESSION_IDLE_MS (240 min), SUMMARY_ALARM_MS (30 min), CONTEXT_MAX_CHARS (12000), MAX_CONTEXT_TURNS (10)
- [ ] Commit: `feat(session): add shared session types and constants`

---

### Task 3: Context Injection Utility (TDD)

**Files:** Create `test/unit/context-injection.test.ts`, Create `src/session/context-injection.ts`

- [ ] Write failing tests: empty turns, basic formatting (User/V labels), token budget truncation (sliding window), credential stripping (Invariant #1), PII stripping (Invariant #10)
- [ ] Run tests — verify FAIL
- [ ] Implement `formatContextForInjection(turns, maxChars)`: sort by turn_number, format as `**User:**`/`**V:**`, sliding window truncation with `[earlier context omitted — N messages]`, `filterCredentials()` + `scrubPii()` on all content
- [ ] Run tests — verify PASS
- [ ] Commit: `feat(session): context injection utility with TDD`

---

### Task 4: SessionDO — Schema + Core RPC Methods (TDD)

**Files:** Create `src/session/session-do.ts`, Create `test/unit/session-do.test.ts`

- [ ] Write failing tests: addTurn stores turn and resets alarm, getActiveSession returns session within 240-min sliding window, getActiveSession returns null after idle, lookupTurnSession finds session by messageId, lookupTurnSession returns null for unknown messageId (stale reply tier 2 fallback), getContextForInjection returns formatted turns, new session created after idle gap
- [ ] Run tests — verify FAIL
- [ ] Implement SessionDO class extending DurableObject. SQLite schema init in constructor (turns + sessions tables). RPC dispatch via fetch() handler parsing JSON `{ method, params }`. All state to `this.ctx.storage.sql` immediately (no in-memory caching). Alarms set in addTurn() NEVER in constructor (DO alarm TTL trap).
- [ ] Run tests — verify PASS
- [ ] Commit: `feat(session): SessionDO with SQLite schema and core RPC methods`

---

### Task 5: SessionDO Alarm Handler — Deferred Summary + D1 Archive (TDD)

**Files:** Modify `src/session/session-do.ts`, Modify `test/unit/session-do.test.ts`

- [ ] Write failing tests: alarm fires after silence triggers summary, turns archived to D1 session_turns, summary written to D1 memory_entries with session_id FK, summary_status set to 'draft', session resumes after summary then next alarm replaces summary (not append), alarm with no turns is no-op, LLM failure still archives turns (non-destructive)
- [ ] Run tests — verify FAIL
- [ ] Implement alarm() handler: find latest session, read turns from SQLite, call Gemini Flash Lite (use same pattern as hot-cache.ts composeMEMORY), archive turns to D1 session_turns (batch INSERT), write/replace summary in D1 memory_entries, mark summary_status='draft'. On LLM failure: archive turns, log error, don't clear state. Apply filterCredentials() + scrubPii() on summary before D1 write (Invariant #1/#5).
- [ ] Run tests — verify PASS
- [ ] Commit: `feat(session): SessionDO alarm handler — deferred summarization + D1 archival`

---

### Task 6: Wire SessionDO into Worker + Wrangler

**Files:** Modify `src/worker.ts`, Modify `src/types.ts`, Modify `wrangler.toml`

- [ ] Add `SESSIONS_DO: DurableObjectNamespace` to Env type in `src/types.ts`
- [ ] Add `export { SessionDO } from "./session/session-do"` at top of `src/worker.ts`
- [ ] Add to wrangler.toml: `[[durable_objects.bindings]]` with name="SESSIONS_DO" class_name="SessionDO", and `[[migrations]]` tag="v2" new_sqlite_classes=["SessionDO"]
- [ ] Run typecheck: `pnpm typecheck`
- [ ] Commit: `feat(session): wire SessionDO binding into Worker + wrangler config`

---

### Task 7: Extract thread_id from Telegram Webhook

**Files:** Modify `src/handlers/telegram-webhook.ts`, Modify `src/handlers/telegram-delegation.ts` (DelegationRequest interface)

- [ ] Add `message_thread_id: z.number().optional()` to TextMessageSchema in telegram-webhook.ts
- [ ] Pass `threadId: msg.message_thread_id` to handleTelegramDelegation call
- [ ] Add `threadId?: number` to DelegationRequest interface in telegram-delegation.ts
- [ ] Run typecheck: `pnpm typecheck`
- [ ] Commit: `feat(session): extract Telegram message_thread_id for thread-mode sessions`

---

### Task 8: Replace resolveSessionId with 3-Tier SessionDO Resolution + Context Injection

**Files:** Modify `src/handlers/telegram-delegation.ts`

This is the core integration — the biggest behavioral change.

- [ ] Add `SESSIONS_DO` to DelegationEnv Pick type
- [ ] Replace sync `resolveSessionId()` with async 3-tier version: Tier 1 (threadId present → `tg-{chatId}-thread-{threadId}`), Tier 2 (replyToMessageId → DO.lookupTurnSession, fallback to tier 3 if null), Tier 3 (DO.getActiveSession within 240 min, or new `tg-{chatId}-{epoch}`)
- [ ] After resolving sessionId: call DO.getContextForInjection → format as `## Prior conversation\n{context}\n\n## Current message\n{text}` → use enriched prompt for R2 write
- [ ] Call DO.addTurn to store user turn (best-effort, non-fatal)
- [ ] Change R2 prompt write from `request.messageText` to `enrichedPrompt`
- [ ] Run typecheck + tests: `pnpm typecheck && pnpm test`
- [ ] Commit: `feat(session): 3-tier session resolution + context injection via SessionDO`

---

### Task 9: Store Assistant Turns in delegation-callback.ts

**Files:** Modify `src/handlers/delegation-callback.ts`

- [ ] After sending response to Telegram (step 8) and before persisting R2 context (step 9): call SessionDO.addTurn with role="assistant", content=safeResponse. Best-effort with try/catch (non-fatal).
- [ ] Requires extracting chatId from metadata and session_id from callback body to construct DO stub.
- [ ] Run tests: `pnpm test`
- [ ] Commit: `feat(session): store assistant turns in SessionDO via delegation callback`

---

### Task 10: OC Config + Session Pruning

**Files:** Modify `container/config/.openclaw/openclaw.json`, Modify `src/handlers/memory-consolidation.ts`

- [ ] Change maxEntries from 100 to 500 in openclaw.json session.maintenance
- [ ] Add session_turns pruning (>7d) to start of handleMemoryConsolidation(): `DELETE FROM session_turns WHERE created_at < datetime('now', '-7 days')` — best-effort, non-fatal
- [ ] Run tests: `pnpm test`
- [ ] Commit: `chore(session): bump OC maxEntries to 500, add 7-day session_turns pruning`

---

### Task 11: Quality Gates + Deploy

- [ ] Full test suite: `pnpm test`
- [ ] Typecheck: `pnpm typecheck`
- [ ] Lint: `pnpm lint`
- [ ] Apply D1 migration: `npx wrangler d1 migrations apply moltworker-db`
- [ ] Deploy: `npx wrangler deploy`
- [ ] E2E: Send "My favorite color is blue" → 1 min later "What's my favorite color?" → OC knows "blue" (same session). Wait 31 min → check D1 for archived turns. After 4+ hours → new message → OC doesn't know (new session).
- [ ] Commit + PR: `feat(session): session continuity E2E verified`
