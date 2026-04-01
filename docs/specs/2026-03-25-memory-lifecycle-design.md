# OpenClaw Memory Lifecycle — Design Spec

## Context

OpenClaw has no session-to-session memory loop. Each session starts with static workspace files and a prompt, executes, sends a response to Telegram, and dies. No diary. No reflection. No "what did I learn yesterday." The D1+Vectorize shared memory system exists but is non-functional (wrong R2 bucket, embeddings never wired, no write tool for OC).

This spec designs the complete memory lifecycle: **session start injection**, **session end reflection**, and **automated consolidation** — powered by the Worker (V1) using Gemini Flash Lite 3.1 for cost-efficient LLM operations.

---

## Architecture: Two-Tier Cache + D1 Deep Storage

```
L1: workspace/MEMORY.md (always loaded, Worker-maintained, ~500 lines)
    ├── Principles — long-lived patterns (promoted after 3+ occurrences over 7+ days)
    │   └── Each with good/bad examples + D1 reference IDs
    ├── Recent Sessions — last 2-3 days of session summaries (rotated by cron)
    └── Active Context — ongoing projects, preferences, blockers

L2: D1 + Vectorize (on-demand via mem_search / mem_observe)
    ├── Full diary entries (all sessions, category-tagged)
    ├── Entity extractions (people, projects, terms)
    ├── Claude Code observations
    └── Searchable by keyword (FTS5) + semantically (Vectorize embeddings)

Workspace: Clean — only persona files + MEMORY.md
    ├── SOUL.md, USER.md, IDENTITY.md (static persona)
    ├── TOOLS.md, AGENTS.md, BOOTSTRAP.md (operational)
    ├── TASKS.md (active tasks)
    ├── MEMORY.md (L1 hot cache — Worker-maintained)
    └── memory/ + data/ (synced from productivity-hub, read-only reference)
```

---

## Design Decision Record

| Decision | Resolution | Rationale |
|----------|-----------|-----------|
| Worker LLM model | Gemini Flash Lite 3.1 via AI Gateway | Cost-efficient for summarization/composition |
| Diary generation | Agent-generated (OC writes via `mem_observe` tool) | OC has richest context about what mattered |
| Diary trigger | System prompt instruction + Worker fallback | Primary: OC calls `mem_observe` per SOUL.md. Fallback: Worker generates if OC skips |
| Session start injection | Worker updates `workspace/MEMORY.md` before session | Zero bootstrap overhead; OC reads during BOOTSTRAP.md Step 2 |
| Promotion timeframe | 3+ occurrences across 7+ days | Prevents flash-in-the-pan patterns from entering Principles |
| MEMORY.md cap | 500 lines (~10KB, ~2500 tokens) | Self-contained; OC doesn't have Claude Code's layered file system |
| Diary storage | D1 via `mem_observe` MCP tool (not workspace files) | Keeps workspace clean; immediate D1 indexing + Vectorize embeddings |
| Memory categories | `briefing` / `chat` / `project` / `principle` | Different lifecycles for cron vs Telegram vs project-scoped memories |
| Cron timing | `0 4 * * *` UTC (midnight EDT) | Processes all sessions from prior 24 hours |

---

## 1. Session Start: Worker Pre-Injection via MEMORY.md

### Flow

Before writing the prompt to R2, the Worker:

1. Queries D1 for diary entries from the last 48 hours (provides overlap margin)
2. Reads current `workspace/MEMORY.md` from R2 (to preserve Principles section)
3. Calls Gemini Flash Lite 3.1 via AI Gateway to compose updated MEMORY.md:
   - Preserves Principles section (only modified during midnight consolidation)
   - Updates Recent Sessions with latest diary summaries
   - Updates Active Context with ongoing work items
4. Writes updated `MEMORY.md` to R2 workspace: `moltworker-workspace/workspace/MEMORY.md`
5. OC reads it during BOOTSTRAP.md Step 2 — zero retrieval overhead

### MEMORY.md Structure

```markdown
# Memory

## Principles (long-lived patterns — promoted after 3+ sessions over 7+ days)

| # | Pattern | Evidence | D1 Ref |
|---|---------|----------|--------|
| 1 | Always refresh OAuth token before container spawn | 3 failures from expired tokens across 3/18, 3/20, 3/22 | `mem://abc123` |
| 2 | Telegram message length must be < 4096 chars | Truncation caused data loss on 3/15, 3/19, 3/21 | `mem://def456` |

### Example: OAuth Token Refresh (Principle #1)
**Incorrect**: Spawned container with expired token → OC got 401 from Gmail API
**Learned**: Token has 1-hour TTL; cron runs at fixed time but token may have been issued hours earlier
**Correct**: Call `refreshReadOnlyToken()` → validate expiry > 5 min → pass to container env
**Source**: [mem://abc123] [mem://ghi789]

## Recent Sessions (last 2-3 days, rotated by midnight cron)

### 2026-03-25
- **Briefing** (11:30 UTC): Compiled daily update. Gmail: 12 priority emails. Calendar: 3 meetings. Jira: 2 blocked tickets. [mem://session-001]
- **Telegram** (14:22 UTC): Chief asked about Q2 OKR status. Pulled from Jira + Confluence. [mem://session-002]

### 2026-03-24
- **Briefing** (11:30 UTC): Standard briefing. Noted Granola API was returning stale data — flagged for investigation. [mem://session-003]

## Active Context (ongoing projects, preferences, blockers)

- **Current focus**: moltworker-poc memory framework (this project)
- **Chief's preferences**: Bullet points for status, detailed for technical
- **Blocker**: Vectorize index may not be created yet — verify before deploying
- **Ongoing**: Daily briefing includes Gmail, Calendar, Jira, Granola
```

### Where This Runs

**Scheduled briefing** (`src/handlers/scheduled.ts`): Before skill prompt write, call `updateMemoryHotCache(env)`.
**Telegram delegation** (`src/handlers/telegram-delegation.ts`): Before prompt write, call `updateMemoryHotCache(env)`.

New function: `src/memory/hot-cache.ts` → `updateMemoryHotCache(env: Env)`:
- Reads diary entries from D1 (last 48h)
- Reads current MEMORY.md from R2
- Calls Gemini Flash Lite via AI Gateway for composition
- Writes updated MEMORY.md to R2 workspace

---

## 2. Session End: Agent-Generated Diary via `mem_observe`

### New MCP Tool: `mem_observe`

**Input schema:**
```typescript
const MemObserveSchema = z.object({
  title: z.string().min(1).max(200),
  content: z.string().min(1).max(10000),
  category: z.enum(["briefing", "chat", "project", "principle"]),
});
```

**Tool registration:**
- Name: `mem_observe`
- HITL: `false` (auto-approved — writing to own memory is safe)
- Timeout: 15s
- Description: "Record a memory observation to shared long-term memory. Use at the end of every session to capture what you learned."

**Handler flow:**
1. Validate input with Zod
2. Scrub credentials + PII (Invariants #1, #5)
3. Validate size (Invariant #4)
4. Insert to D1 `memory_entries` with `source: "openclaw"`, `category` column
5. Generate embedding via Workers AI (384-dim, `@cf/baai/bge-small-en-v1.5`)
6. Upsert embedding to Vectorize
7. Audit log the write (Invariant #2)
8. Return `{ id, status: "observed" }`

### D1 Schema Change

Add `category` column to `memory_entries`:

```sql
-- Migration 004
ALTER TABLE memory_entries ADD COLUMN category TEXT DEFAULT 'project';
```

### OC Diary Trigger: System Prompt + Worker Fallback

**Primary (agent-driven):** Add to `workspace/AGENTS.md` or `workspace/SOUL.md`:

> **Session Reflection (mandatory):** Before writing your final response, call `mem_observe` to record what you learned this session. Include:
> - What was the task and outcome?
> - What worked well? What didn't?
> - Any patterns, gotchas, or preferences discovered?
> - Category: `briefing` (for scheduled sessions), `chat` (for Telegram), `project` (for technical learnings)

**Fallback (Worker-driven):** In `src/handlers/delegation-callback.ts`, after sending the Telegram response:
1. Check audit log for `mem_observe` calls in this session
2. If none found → generate diary via Gemini Flash Lite 3.1:
   - Input: the session prompt + response (already in R2)
   - Output: structured diary entry
   - Write to D1 via `indexEntry()` with embeddings
3. Log fallback activation to audit trail

---

## 3. Automated Consolidation: Midnight Cron

### New Cron: `0 4 * * *` UTC (midnight EDT)

**Handler:** `src/handlers/memory-consolidation.ts`

**Flow:**
1. Query D1 for all diary entries from last 24 hours
2. Query D1 for all diary entries from last 7 days (for pattern detection)
3. Read current `workspace/MEMORY.md` from R2
4. Call Gemini Flash Lite 3.1 via AI Gateway with consolidation prompt:

```
You are a memory consolidation agent. Given:
- Today's session diaries (last 24h)
- This week's session diaries (last 7 days)
- Current MEMORY.md

Tasks:
1. PRINCIPLES: Check if any pattern appears 3+ times across 7+ days.
   If yes, promote to Principles with good/bad example and D1 reference IDs.
2. RECENT SESSIONS: Replace with last 2-3 days of session summaries.
   Remove entries older than 3 days.
3. ACTIVE CONTEXT: Update ongoing projects, preferences, blockers.
   Demote items not referenced in 7+ days.
4. Keep total under 500 lines.

Output the complete updated MEMORY.md.
```

5. Write updated MEMORY.md to R2 workspace
6. Audit log the consolidation result (entries processed, patterns promoted)

### Wrangler Cron Config

```toml
[triggers]
crons = ["30 11 * * *", "0 4 * * *"]
```

The `handleScheduled` function dispatches based on trigger time:
- `30 11 * * *` → existing briefing pipeline
- `0 4 * * *` → memory consolidation pipeline

---

## 4. Bug Fixes (Prerequisites)

These must be fixed first — the memory lifecycle depends on functional D1+Vectorize.

### Bug 1: Fix R2 bucket in cron indexer

**File:** `src/handlers/scheduled.ts` (line 64)

Change `env.R2_SESSIONS` → `env.R2_WORKSPACE`, prefix `"memory/"` → `"workspace/memory/"`.

### Bug 2: Wire embeddings into indexing pipeline

**File:** `src/memory/indexer.ts`

- Add optional `ai?: AiBinding` and `vectorize?: VectorizeBinding` to `indexEntry()` + `indexR2Files()`
- After D1 INSERT (line 195): generate embedding, upsert to Vectorize (best-effort)
- Pass bindings from `scheduled.ts` and `memory-api.ts`

### Bug 3: Verify Env types include AI + VECTORIZE

**File:** `src/types.ts`

---

## Files to Create/Modify

### New Files
| File | Purpose |
|------|---------|
| `src/tools/mem-observe.ts` | New MCP tool for OC diary writes |
| `src/memory/hot-cache.ts` | Worker-side MEMORY.md composition (Gemini Flash Lite) |
| `src/handlers/memory-consolidation.ts` | Midnight cron handler for pattern detection + MEMORY.md update |
| `migrations/004_memory_category.sql` | Add `category` column to memory_entries |
| `test/unit/mem-observe.test.ts` | Tests for the new tool |
| `test/unit/hot-cache.test.ts` | Tests for MEMORY.md composition |
| `test/unit/memory-consolidation.test.ts` | Tests for midnight cron |

### Modified Files
| File | Change |
|------|--------|
| `src/handlers/scheduled.ts` | Fix R2 bucket; add `updateMemoryHotCache()` call; dispatch consolidation cron |
| `src/handlers/telegram-delegation.ts` | Add `updateMemoryHotCache()` call before prompt write |
| `src/handlers/delegation-callback.ts` | Add fallback diary generation if OC didn't call mem_observe |
| `src/memory/indexer.ts` | Wire embeddings into `indexEntry()` + `indexR2Files()` |
| `src/handlers/memory-api.ts` | Pass AI/VECTORIZE bindings |
| `src/tools/register-all.ts` | Register `mem_observe` tool (update tool count in tests) |
| `src/types.ts` | Verify AI + VECTORIZE in Env; add Gemini Flash Lite model config |
| `workspace/SOUL.md` or `workspace/AGENTS.md` | Add session reflection instructions |
| `workspace/BOOTSTRAP.md` | Enhance Step 2 to reference MEMORY.md + mem_search |
| `workspace/TOOLS.md` | Document `mem_observe` tool |
| `wrangler.toml` | Add midnight cron trigger |
| `docs/BACKLOG.md` | Update memory-related items |

### Workspace Uploads (post-edit)
```bash
npx wrangler r2 object put "moltworker-workspace/workspace/BOOTSTRAP.md" --file workspace/BOOTSTRAP.md --remote
npx wrangler r2 object put "moltworker-workspace/workspace/AGENTS.md" --file workspace/AGENTS.md --remote
npx wrangler r2 object put "moltworker-workspace/workspace/TOOLS.md" --file workspace/TOOLS.md --remote
```

## Worker LLM Prompts (Gemini Flash Lite 3.1 via AI Gateway)

### A. Session Start — `updateMemoryHotCache()` prompt

```
You are a memory curator for an AI agent named V. Your job is to compose
a concise MEMORY.md file that V will read at the start of every session.

INPUTS:
- Current MEMORY.md (preserve the Principles section unchanged)
- Recent diary entries from D1 (last 48 hours)
- Session source metadata (briefing vs chat vs project)

RULES:
1. PRINCIPLES section: DO NOT modify. Copy verbatim from current MEMORY.md.
   (Principles are only updated during midnight consolidation.)
2. RECENT SESSIONS section: Replace with summaries of the last 2-3 days
   of diary entries. Each entry: one line with session type, time, and
   key outcome. Include D1 reference ID as [mem://id].
3. ACTIVE CONTEXT section: Update with ongoing projects, user preferences,
   and blockers extracted from recent diary entries. Remove items not
   referenced in 7+ days.
4. Total output MUST be under 500 lines.
5. Use markdown tables where appropriate for scannability.
6. Label pattern examples as "Incorrect" (not "Bad") and "Correct".

OUTPUT: The complete updated MEMORY.md content.
```

### B. Midnight Consolidation prompt

```
You are a memory consolidation agent. Analyze session diary entries and
update MEMORY.md with long-term patterns.

INPUTS:
- All diary entries from the last 24 hours (today's sessions)
- All diary entries from the last 7 days (for pattern detection)
- Current MEMORY.md

TASKS:
1. PATTERN DETECTION: Identify patterns that appear 3+ times across
   sessions spanning 7+ days. For each new pattern:
   - Write a one-line principle statement
   - Include an "Incorrect/Correct" example pair showing what went wrong
     and what should happen instead
   - Reference the D1 diary entry IDs as evidence: [mem://id]

2. RECENT SESSIONS: Replace with summaries from the last 2-3 days.
   Archive older entries (they remain searchable in D1 via mem_search).

3. ACTIVE CONTEXT: Update ongoing projects, preferences, blockers.
   Demote items not referenced in 7+ days (remove from MEMORY.md;
   they stay in D1).

4. Keep total under 500 lines. Prioritize Principles > Active Context
   > Recent Sessions if space is tight.

OUTPUT: The complete updated MEMORY.md content.
```

### C. Fallback Diary Generation prompt (when OC skipped `mem_observe`)

```
You are generating a session diary entry for an AI agent session.
Given the session prompt and response, extract:

1. TITLE: One-line summary of the session task
2. CONTENT: 3-5 bullet points covering:
   - What was requested and the outcome
   - Any challenges encountered
   - Patterns or gotchas discovered
   - User preferences observed
3. CATEGORY: One of: briefing, chat, project

Keep it concise — under 500 words. Focus on what's worth remembering
for future sessions.
```

---

## D1 Data Model (Complete)

### Entity-Relationship Diagram

```
┌─────────────────────────────────────────────────────────────┐
│                        D1 (SQLite)                          │
│                                                             │
│  ┌──────────────────────┐    ┌────────────────────────┐     │
│  │   memory_entries      │    │   memory_fts (FTS5)    │     │
│  │   (core table)        │◄──►│   (virtual table)      │     │
│  ├──────────────────────┤    ├────────────────────────┤     │
│  │ id         TEXT PK    │    │ title    TEXT           │     │
│  │ source     TEXT       │    │ content  TEXT           │     │
│  │ category   TEXT       │    │ (auto-synced via        │     │
│  │ file_path  TEXT NULL  │    │  INSERT/UPDATE/DELETE   │     │
│  │ title      TEXT       │    │  triggers)              │     │
│  │ content    TEXT       │    └────────────────────────┘     │
│  │ content_hash TEXT UQ  │                                   │
│  │ indexed_at  TEXT      │    ┌────────────────────────┐     │
│  │ source_mod  TEXT NULL │    │   memory_stats          │     │
│  │ created_at  TEXT      │    │   (quota tracking)      │     │
│  └──────┬───────────────┘    ├────────────────────────┤     │
│         │                     │ source      TEXT PK     │     │
│         │ 1:1 (shared ID)    │ entry_count INTEGER     │     │
│         │                     │ total_bytes INTEGER     │     │
│         ▼                     │ updated_at  TEXT        │     │
│  ┌──────────────────────┐    └────────────────────────┘     │
│  │   Vectorize Index     │                                   │
│  │   (moltworker-        │                                   │
│  │    embeddings)        │                                   │
│  ├──────────────────────┤                                   │
│  │ id      TEXT (= D1 id)│                                   │
│  │ values  FLOAT[384]   │                                   │
│  │ metadata:            │                                   │
│  │   source  TEXT       │                                   │
│  │   title   TEXT       │                                   │
│  │   category TEXT      │                                   │
│  └──────────────────────┘                                   │
└─────────────────────────────────────────────────────────────┘
```

### memory_entries columns

| Column | Type | Constraints | Purpose |
|--------|------|------------|---------|
| `id` | TEXT | PRIMARY KEY | UUID, shared with Vectorize index |
| `source` | TEXT | NOT NULL | `"openclaw"` or `"claude-code"` |
| `category` | TEXT | DEFAULT `"project"` | `"briefing"` / `"chat"` / `"project"` / `"principle"` |
| `file_path` | TEXT | NULL | R2 key if indexed from file; NULL for `mem_observe` writes |
| `title` | TEXT | NOT NULL | Diary entry title / pattern name |
| `content` | TEXT | NOT NULL | Full diary content (scrubbed of credentials + PII) |
| `content_hash` | TEXT | UNIQUE | SHA-256 of content (dedup) |
| `indexed_at` | TEXT | DEFAULT `datetime('now')` | When indexed (ISO 8601) |
| `source_modified` | TEXT | NULL | Original file modification time |
| `created_at` | TEXT | DEFAULT `datetime('now')` | Row creation time |

### Indexes

```sql
CREATE UNIQUE INDEX idx_memory_content_hash ON memory_entries(content_hash);
CREATE INDEX idx_memory_source ON memory_entries(source);
CREATE INDEX idx_memory_category ON memory_entries(category);
CREATE INDEX idx_memory_indexed_at ON memory_entries(indexed_at DESC);
CREATE INDEX idx_memory_source_category ON memory_entries(source, category);
```

### Vectorize relationship

- Entry `id` in Vectorize = D1 `memory_entries.id` (1:1)
- Vectorize `metadata` stores `source`, `title`, `category` for filtered queries
- Vectorize `values` = 384-dim embedding from `@cf/baai/bge-small-en-v1.5`
- Query flow: Vectorize returns IDs + scores → D1 lookup for full content

### Migration 004 (new)

```sql
ALTER TABLE memory_entries ADD COLUMN category TEXT DEFAULT 'project';
ALTER TABLE memory_entries ADD COLUMN created_at TEXT DEFAULT (datetime('now'));
CREATE INDEX idx_memory_category ON memory_entries(category);
CREATE INDEX idx_memory_source_category ON memory_entries(source, category);
```

### Key query patterns

```sql
-- Session start: recent diaries (last 48h)
SELECT id, source, category, title, content, indexed_at
FROM memory_entries
WHERE indexed_at > datetime('now', '-48 hours')
ORDER BY indexed_at DESC;

-- Midnight cron: last 24h for daily processing
SELECT id, source, category, title, content, indexed_at
FROM memory_entries
WHERE indexed_at > datetime('now', '-24 hours')
ORDER BY indexed_at DESC;

-- Midnight cron: last 7 days for pattern detection
SELECT id, source, category, title, content, indexed_at
FROM memory_entries
WHERE indexed_at > datetime('now', '-7 days')
ORDER BY indexed_at DESC;
```

---

## Existing Code to Reuse

| Function | Location | Used By |
|----------|----------|---------|
| `generateEmbeddings()` | `src/memory/embeddings.ts:53` | `indexEntry()`, `mem_observe` |
| `upsertEmbeddings()` | `src/memory/embeddings.ts:82` | `indexEntry()`, `mem_observe` |
| `hybridSearch()` | `src/memory/search.ts:207` | `mem_search` (existing) |
| `indexEntry()` | `src/memory/indexer.ts:140` | `mem_observe`, cron indexer, observe API |
| `scrubContent()` | `src/memory/indexer.ts:117` | All write paths |
| `filterCredentials()` | `src/security/credential-filter.ts` | All write paths |
| `scrubPii()` | `src/security/pii-filter.ts` | All write paths |
| `AuditLogger` | `src/services/audit-logger.ts` | All handlers |

---

## Implementation Phases

### Phase 1: Fix Infrastructure (Prerequisites)
- Fix R2 bucket in indexer
- Wire embeddings into indexEntry/indexR2Files
- Add `category` column to D1 (migration 004)
- Verify Vectorize index exists in production
- Tests for all bug fixes

### Phase 2: Session End — `mem_observe` Tool
- Create `mem_observe` MCP tool
- Register in tool registry (update tool count in 3 test files)
- Add to tool policy (auto-approved write)
- Update workspace docs (TOOLS.md, AGENTS.md/SOUL.md)
- Add fallback diary generation in delegation callback
- Tests

### Phase 3: Session Start — MEMORY.md Hot Cache
- Create `updateMemoryHotCache()` with Gemini Flash Lite integration
- Wire into scheduled handler + Telegram delegation handler
- Create initial MEMORY.md template in workspace
- Tests

### Phase 4: Midnight Cron — Consolidation
- Create memory consolidation handler
- Add cron trigger to wrangler.toml
- Implement pattern detection + promotion logic
- Implement good/bad example generation with D1 references
- Tests

### Phase 5: Deploy + Verify
- Deploy to production
- Trigger a Telegram session → verify OC writes diary via mem_observe
- Trigger briefing cron → verify MEMORY.md gets updated
- Wait for midnight cron → verify consolidation runs
- Verify mem_search returns hybrid results (FTS + Vectorize)

---

## Verification

1. `pnpm test` — all existing + new tests pass
2. `pnpm typecheck` — no type errors
3. `pnpm lint` — clean
4. E2E: Send message to Telegram → OC processes → diary written to D1 → MEMORY.md updated next session → OC reads MEMORY.md and references yesterday's work
5. Verify Vectorize has embeddings: `mem_search` returns results with fusion scores (not just rank-based FTS scores)
6. Verify midnight cron: patterns promoted to Principles after 7-day accumulation

---

## Security Considerations

- `mem_observe` goes through Worker security boundary — content scrubbed for credentials + PII before D1 persistence (Invariants #1, #5)
- Memory entries audited (Invariant #2)
- Size caps enforced (Invariant #4) — 256KB per entry, 500-line MEMORY.md cap
- MEMORY.md is Worker-maintained — OC cannot modify it directly (it reads via FUSE, Worker writes via R2 API)
- Gemini Flash Lite calls go through AI Gateway (rate limiting, logging)
- No real credentials in D1 memory entries (scrubbed at write time)
