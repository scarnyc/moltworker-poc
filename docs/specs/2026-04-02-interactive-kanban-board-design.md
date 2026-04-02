# MOL-8: Interactive Kanban Board

**Date:** 2026-04-02
**Epic:** MOL-1 (v.3 — Context Engineering & Platform Capabilities)
**Status:** Design approved

## Context

Tasks are currently tracked in `workspace/TASKS.md` — a flat markdown file with priority sections (Critical/High/Medium/Low/Someday). This works for Claude-mediated task management but lacks visual interaction, drag-and-drop prioritization, and inline editing. MOL-8 replaces it with a Worker-served interactive Kanban board backed by D1, accessible both through a browser UI and OpenClaw MCP tools.

## Requirements

1. Worker-served web app at `/board` — single HTML page with inline CSS/JS
2. Columns: **Critical | High | Medium | Low | Someday | Done**
3. D1 persistence — new `board_tasks` table (deprecated `tasks` table dropped)
4. Bearer token auth — `BOARD_AUTH_TOKEN` secret, timing-safe comparison
5. Full CRUD MCP tools — OpenClaw can list, create, update, move, and complete tasks
6. Drag-and-drop between columns, inline title editing, card creation/deletion
7. Aesthetically pleasing dark theme with color-coded columns
8. Initial seed from TASKS.md content

## Non-Goals

- Real-time collaboration / WebSocket push (single user)
- Subtasks or nested cards
- Due dates or calendar integration (future enhancement)
- Zero Trust Access (follow-up — bearer token is the interim auth)

---

## Architecture

```
Browser ──Bearer Token──▶ Worker /board (serves HTML)
  │                        │
  │ fetch() w/ token       │
  ▼                        ▼
/board/api/*  ◀──────▶  D1 board_tasks table
                           ▲
                           │
OpenClaw ──MCP tools──▶ Worker MCP server
(list/create/update/     (same D1 table)
 move/complete)
```

Two entry points, one data store:
- **Humans** use the Kanban UI at `/board` (drag-drop, inline edit → REST API)
- **OpenClaw** uses MCP tools (e.g., "add a task" from Telegram → same D1 table)

---

## D1 Schema

Migration `012_board_tasks.sql`:

```sql
-- Drop deprecated GTD-style tasks table (migration 002, never used in code)
DROP TABLE IF EXISTS tasks;
DROP INDEX IF EXISTS idx_tasks_section;
DROP INDEX IF EXISTS idx_tasks_updated;

-- Kanban board tasks with priority columns
CREATE TABLE IF NOT EXISTS board_tasks (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  title      TEXT NOT NULL,
  body       TEXT DEFAULT '',
  column     TEXT NOT NULL CHECK ("column" IN ('critical','high','medium','low','someday','done')),
  position   REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  done_at    TEXT,
  tags       TEXT DEFAULT '[]',
  source     TEXT DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_tasks_column ON board_tasks("column", position);
CREATE INDEX IF NOT EXISTS idx_board_tasks_updated ON board_tasks(updated_at DESC);
```

Design decisions:
- **`column`** uses lowercase enum matching UI column identifiers (quoted because `column` is a SQL keyword)
- **`position REAL`** enables fractional positioning for drag-and-drop — insert between 1.0 and 2.0 → 1.5, no reindexing
- **`tags TEXT`** stores JSON array (D1/SQLite); parsed client-side
- **`source`** tracks origin: `"seed:TASKS.md"`, `"mcp:create_board_task"`, `"ui"`

---

## Auth Middleware

**File:** `src/middleware/board-auth.ts`

Follows the `sandbox-auth.ts` pattern exactly:
1. Check `Authorization: Bearer <token>` header
2. Fall back to `?token=<value>` query param (bookmarkable URLs)
3. Timing-safe comparison via `timingSafeEqual()` against `BOARD_AUTH_TOKEN` env secret
4. Return 401 with generic error (no credential leakage — Invariant #1)

**Env type:** Add `BOARD_AUTH_TOKEN: string` to `Env` in `src/types.ts`.

**Token flow in UI:** Page extracts token from URL `?token=` param on load, stores in `sessionStorage`, strips from URL bar (via `history.replaceState`), attaches to all `fetch()` calls as Bearer header.

---

## REST API

**File:** `src/handlers/board-api.ts`

All endpoints behind `boardAuth()` middleware. All `:id` params validated with `/^[a-zA-Z0-9_-]+$/` (Invariant #12).

| Method | Route | Body | Response |
|--------|-------|------|----------|
| `GET` | `/board/api/tasks` | — (optional `?column=`) | `{ tasks: BoardTask[] }` |
| `POST` | `/board/api/tasks` | `{ title, column, body?, tags? }` | `{ task: BoardTask }` |
| `PUT` | `/board/api/tasks/:id` | `{ title?, body?, tags? }` | `{ task: BoardTask }` |
| `PATCH` | `/board/api/tasks/:id/move` | `{ column, afterId? }` | `{ task: BoardTask }` |
| `DELETE` | `/board/api/tasks/:id` | — | `{ deleted: true }` |
| `POST` | `/board/api/tasks/seed` | — | `{ seeded: number }` |

**Move logic:** When `afterId` is provided, compute position as midpoint between `afterId`'s position and the next task's position. When omitted, position = max in target column + 1. Moving to `done` sets `done_at`.

**Seed endpoint:** Idempotent — returns `{ seeded: 0 }` if board already has tasks.

---

## Frontend UI

**File:** `src/board/board-html.ts` — exports `renderBoardHtml(): string`

### Layout
- 6-column CSS Grid, each column scrollable with overflow-y auto
- Column headers: colored bar + title + task count
- Cards: white/dark surface, title, truncated body preview, tag pills
- Responsive: columns collapse to horizontal scroll on narrow viewports

### Color Scheme (dark theme)
| Column | Header Color | Accent |
|--------|-------------|--------|
| Critical | `#ef4444` (red) | Red left border on cards |
| High | `#f97316` (orange) | Orange border |
| Medium | `#eab308` (amber) | Amber border |
| Low | `#3b82f6` (blue) | Blue border |
| Someday | `#64748b` (slate) | Slate border |
| Done | `#22c55e` (green) | Green border, muted card opacity |

### Interactions
- **Drag-and-drop:** HTML5 Drag and Drop API. Visual feedback: drop zone highlight, insertion indicator line, drag ghost at 60% opacity
- **Inline edit:** Double-click title → contentEditable. Blur/Enter → `PUT /board/api/tasks/:id`
- **Add card:** "+" button at column bottom → inline form (title input + column auto-set)
- **Delete:** Trash icon on card hover → `DELETE /board/api/tasks/:id` with confirm dialog
- **Card expand:** Click card body area to expand/collapse full description

### State Management
- Fetch all tasks on load via `GET /board/api/tasks`
- Store in `Map<id, Task>` in memory
- After each mutation: re-fetch from server (no optimistic updates — simplicity for single-user)
- Error handling: toast notification on API failure, card snaps back on failed drag

---

## MCP Tools

**File:** `src/tools/board.ts`

| Tool | HITL | Budget | Description |
|------|------|--------|-------------|
| `list_board_tasks` | allow | — | List tasks, optional column filter |
| `create_board_task` | ask | 10/session | Create a task in specified column |
| `update_board_task` | ask | 15/session | Update title/body/tags |
| `move_board_task` | allow | — | Move task to different column |
| `complete_board_task` | allow | — | Move task to Done column |

Write tools (`create`, `update`) return `ActionReceipt` with `resourceUrl` pointing to `/board`.

**Registration impacts:**
- `register-all.ts`: TOOL_REGISTRY 41 → 46
- `tool-policy.ts`: DEFAULT_TOOL_POLICY 42 → 47
- `session/types.ts`: add to DEFAULT_TOOL_BUDGETS
- `owasp-assessment.test.ts`: update `toBe(41)` → `toBe(46)`
- `browser-tools.test.ts`: update `toBe(42)` → `toBe(47)`

**No `credentialKey`** — these tools operate on local D1, not external APIs.

---

## Seed Strategy

**File:** `src/board/seed-tasks.ts`

Parses TASKS.md format:
- `## Critical` → column `critical`, `## High` → `high`, etc.
- `- [x] text` → column `done` with `done_at = now`
- `- [ ] text` → respective priority column
- `source: "seed:TASKS.md"` on all rows
- Position assigned sequentially (1.0, 2.0, 3.0...) within each column

Idempotent: seed endpoint checks `SELECT COUNT(*) FROM board_tasks` before inserting.

---

## OpenClaw Workspace Docs

- **Update** `workspace/TOOLS.md` — add Board section with tool summaries
- **New** `workspace/tools/board.md` — per-category reference doc teaching OpenClaw how to use the 5 board tools, example prompts, column names

---

## Security Invariant Compliance

| # | Invariant | How This Design Complies |
|---|-----------|--------------------------|
| 1 | No credentials in output | `BOARD_AUTH_TOKEN` never in responses. Generic 401 errors. |
| 2 | All tool calls audited | MCP tools flow through standard audit pipeline. |
| 3 | Blocked categories enforced | All 5 tools have explicit policy entries. |
| 6 | Policy frozen at startup | Entries in frozen `DEFAULT_TOOL_POLICY` / `DEFAULT_TOOL_BUDGETS`. |
| 7 | Tamper-evident audit | MCP calls go through `AuditLogger` hash chain. |
| 8 | SSRF blocked | Board tools do D1 only — no outbound HTTP. |
| 12 | Path whitelist | `:id` params validated with `^[a-zA-Z0-9_-]+$`. |
| 13 | Injection scanning | MCP results go through `scanToolResult()`. |

---

## Files Changed

| File | Action | Description |
|------|--------|-------------|
| `migrations/012_board_tasks.sql` | New | Schema + drop deprecated `tasks` table |
| `src/types.ts` | Edit | Add `BOARD_AUTH_TOKEN` to Env |
| `src/middleware/board-auth.ts` | New | Bearer token middleware |
| `src/handlers/board-api.ts` | New | REST API endpoints |
| `src/board/board-html.ts` | New | Kanban UI (HTML/CSS/JS) |
| `src/board/seed-tasks.ts` | New | TASKS.md parser |
| `src/tools/board.ts` | New | 5 MCP tools |
| `src/tools/register-all.ts` | Edit | Register 5 board tools |
| `src/security/tool-policy.ts` | Edit | 5 policy entries |
| `src/session/types.ts` | Edit | Budget entries |
| `src/worker.ts` | Edit | Mount `/board` routes |
| `workspace/TOOLS.md` | Edit | Add board section |
| `workspace/tools/board.md` | New | OC reference doc |
| `test/unit/board-tools.test.ts` | New | MCP tool tests |
| `test/unit/board-api.test.ts` | New | REST endpoint tests |
| `test/unit/board-auth.test.ts` | New | Auth middleware tests |
| `test/unit/board-seed.test.ts` | New | Seed parser tests |

---

## Verification Plan

1. `pnpm test` — all tests pass (new board tests + updated count assertions)
2. `pnpm typecheck` — no type errors
3. `pnpm lint` — clean
4. `wrangler dev` → open `/board?token=<test-token>` → visual verification
5. Drag cards between columns → verify D1 position updates
6. Create/edit/delete cards → verify CRUD round-trips
7. Seed endpoint → verify TASKS.md content appears on board
8. Test MCP tools via mock env in unit tests

---

## Follow-ups (not in scope)

- **Zero Trust Access** — replace bearer token auth when CF Access is configured (add JIRA comment to MOL-8)
- **Due dates / calendar integration** — future enhancement
- **Subtasks / card nesting** — future enhancement
- **Real-time sync** — not needed for single-user
