# Productivity Agent MVP — Full-Cloud on Cloudflare Moltworker

**Date:** 2026-03-17
**Status:** Proposed
**Scope:** First agent on the moltworker security platform — ports `~/Code/productivity-hub` from Python/macOS/launchd to TypeScript on Cloudflare

---

## 1. System Architecture

The productivity agent is the first tenant on the moltworker security platform. It proves the pattern end-to-end: Entrypoint Worker orchestrates, Sandbox executes untrusted agent reasoning, and all external communication flows through the Worker's egress proxy.

```
┌─────────────────────────────────────────────────────────────────────┐
│  Cloudflare Edge                                                     │
│                                                                      │
│  ┌──────────────────────┐       ┌───────────────────────────────┐   │
│  │  ENTRYPOINT WORKER    │       │  AI GATEWAY                    │   │
│  │  (Hono + TypeScript)  │──────▶│  Rate limiting, model routing, │   │
│  │                       │       │  prompt caching, cost tracking  │   │
│  │  Auth + routing       │       └───────────────────────────────┘   │
│  │  Egress proxy         │                                           │
│  │  Cron handler         │       ┌───────────────────────────────┐   │
│  │  Slack event handler  │       │  R2 BUCKET                     │   │
│  │  Audit middleware     │       │  Skill bundles, audit archives, │   │
│  │  Policy freeze        │       │  session snapshots              │   │
│  └────────┬─────────────┘       └───────────────────────────────┘   │
│           │                                                          │
│           ▼                      ┌───────────────────────────────┐   │
│  ┌──────────────────────┐       │  D1 DATABASE                   │   │
│  │  SANDBOX 1            │       │  tasks, sessions, audit_log,   │   │
│  │  (productivity-agent) │       │  credentials_meta              │   │
│  │                       │       └───────────────────────────────┘   │
│  │  OpenClaw agent loop  │                                           │
│  │  Comprehensive update │       ┌───────────────────────────────┐   │
│  │  Briefing synthesis   │       │  KV NAMESPACE                  │   │
│  │  Interactive follow-up│       │  Policy config, credential     │   │
│  │                       │       │  bindings, OAuth token cache   │   │
│  │  NO credentials       │       └───────────────────────────────┘   │
│  │  NO direct internet   │                                           │
│  └──────────────────────┘       ┌───────────────────────────────┐   │
│                                  │  CRON TRIGGER                  │   │
│  ┌──────────────────────┐       │  11:30 UTC daily (7:30 AM ET)  │   │
│  │  SANDBOX 2 (future)   │       │  Triggers briefing pipeline    │   │
│  │  (claude-code-agent)  │       └───────────────────────────────┘   │
│  │  PRD + Ralph Loop     │                                           │
│  │  (fast-follow)        │       ┌───────────────────────────────┐   │
│  └──────────────────────┘       │  ZERO TRUST ACCESS              │   │
│                                  │  Gates /api/* endpoints         │   │
│                                  └───────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────┘
```

### Component Mapping: productivity-hub → moltworker

| productivity-hub Component | moltworker Equivalent | Notes |
|---------------------------|----------------------|-------|
| `launchd` cron (7:30 AM ET) | Cron Trigger `0 30 11 * * *` (11:30 UTC) | Single timezone; DST adjustment is fast-follow |
| `comprehensive_update.sh` orchestrator | Worker `scheduled()` handler | Orchestrates 5-phase pipeline |
| `claude -p` with MCP tools | Sandbox OpenClaw agent + egress proxy | MCP tool calls → egress proxy HTTP calls |
| `data/*.json` file storage | D1 (structured) + R2 (large objects) | Tasks in D1, audit archives in R2 |
| `TASKS.md` markdown file | D1 `tasks` table | Structured SQL replaces markdown |
| `slack_responder.py` (Socket Mode) | Slack Events API webhooks | `/api/slack/events` + `/api/slack/interact` |
| `envchain` secrets | Workers Secrets | `wrangler secret put` for provisioning |
| `memory/` files | D1 `context` table (future) | MVP: skip Obsidian/memory; fast-follow |
| `data/notes.json` (Obsidian sync) | Skipped for MVP | Vault is local; R2 sync is future bridge |

---

## 2. Entrypoint Worker Design

The Entrypoint Worker is the trusted boundary — all authentication, credential management, audit logging, and external communication happens here. The Sandbox never touches real credentials or the open internet.

### Routes

| Method | Path | Handler | Auth | Description |
|--------|------|---------|------|-------------|
| POST | `/api/slack/events` | `slackEventsHandler` | Slack signature verification | Slack Events API (message.im) |
| POST | `/api/slack/interact` | `slackInteractHandler` | Slack signature verification | Slack interactive components |
| POST | `/api/briefing/trigger` | `briefingTriggerHandler` | Zero Trust | Manual briefing trigger |
| POST | `/api/sandbox/proxy` | `egressProxyHandler` | Sandbox auth token | Sandbox → external API proxy |
| GET | `/api/health` | `healthHandler` | None | Liveness check |
| — | `scheduled()` | `scheduledHandler` | N/A (Cron Trigger) | Daily briefing pipeline |

### Middleware Stack

Applied in order on every request:

```typescript
const app = new Hono<{ Bindings: Env }>();

// 1. Request ID — unique per request, propagated to all logs
app.use("*", requestIdMiddleware);

// 2. Audit — logs every request to D1 before handler runs (Invariant #2)
app.use("/api/*", auditMiddleware);

// 3. Policy freeze — Object.freeze() config on first request (Invariant #6)
app.use("/api/*", policyFreezeMiddleware);

// 4. Route-specific auth
app.use("/api/slack/*", slackVerifyMiddleware);       // Slack signing secret
app.use("/api/briefing/*", zeroTrustAuthMiddleware);   // CF Access JWT
app.use("/api/sandbox/*", sandboxAuthMiddleware);       // Shared secret token
```

### Slack 3-Second Rule

Slack requires a 200 response within 3 seconds. The Worker uses `ctx.waitUntil()` to acknowledge immediately and process asynchronously:

```typescript
app.post("/api/slack/events", async (c) => {
  const body = await c.req.json();

  // URL verification challenge (Slack app setup)
  if (body.type === "url_verification") {
    return c.json({ challenge: body.challenge });
  }

  // Acknowledge immediately
  c.executionCtx.waitUntil(handleSlackEvent(body, c.env));
  return c.json({ ok: true });
});
```

---

## 3. Egress Proxy with Placeholder Credentials

The Sandbox sees only placeholder tokens. When it needs to call an external API, it sends the request to the Worker's `/api/sandbox/proxy` endpoint. The Worker swaps placeholders for real credentials, validates the destination, and forwards the request.

### Placeholder Token Format

```
MOLTWORKER_PLACEHOLDER_<SERVICE>_<KEY>
```

Examples:
- `MOLTWORKER_PLACEHOLDER_ATLASSIAN_API_TOKEN`
- `MOLTWORKER_PLACEHOLDER_GOOGLE_ACCESS_TOKEN`
- `MOLTWORKER_PLACEHOLDER_SLACK_BOT_TOKEN`
- `MOLTWORKER_PLACEHOLDER_GRANOLA_API_KEY`

### Credential Binding Table

Each credential is bound to specific domains. Cross-service injection is rejected.

| Service | Placeholder Key | Bound Domains | Secret Name | Injection Point |
|---------|----------------|---------------|-------------|-----------------|
| Atlassian | `ATLASSIAN_API_TOKEN` | `*.atlassian.net` | `ATLASSIAN_API_TOKEN` | `Authorization: Basic base64(email:token)` |
| Atlassian | `ATLASSIAN_EMAIL` | `*.atlassian.net` | `ATLASSIAN_EMAIL` | Basic auth username |
| Google | `GOOGLE_ACCESS_TOKEN` | `*.googleapis.com` | (derived — see OAuth below) | `Authorization: Bearer <token>` |
| Slack | `SLACK_BOT_TOKEN` | `slack.com` | `SLACK_BOT_TOKEN` | `Authorization: Bearer <token>` |
| Granola | `GRANOLA_API_KEY` | `api.granola.so` | `GRANOLA_API_KEY` | `Authorization: Bearer <token>` |

### Egress Proxy Flow

```
Sandbox                          Worker (egress proxy)                    External API
  │                                    │                                       │
  │  POST /api/sandbox/proxy           │                                       │
  │  {                                 │                                       │
  │    url: "https://slack.com/api/…", │                                       │
  │    method: "POST",                 │                                       │
  │    headers: {                      │                                       │
  │      Authorization:                │                                       │
  │        "Bearer MOLTWORKER_…_SLACK" │                                       │
  │    },                              │                                       │
  │    body: { channel: "…", … }       │                                       │
  │  }                                 │                                       │
  │ ──────────────────────────────────▶│                                       │
  │                                    │ 1. Validate sandbox auth token        │
  │                                    │ 2. Parse destination URL              │
  │                                    │ 3. SSRF guard (Invariant #8)          │
  │                                    │ 4. Lookup placeholder binding         │
  │                                    │ 5. Verify domain matches binding      │
  │                                    │ 6. Swap placeholder → real credential │
  │                                    │ 7. Audit log the call (Invariant #2)  │
  │                                    │ 8. Forward request                    │
  │                                    │ ────────────────────────────────────▶ │
  │                                    │                                       │
  │                                    │ ◀──────────────────────────────────── │
  │                                    │ 9. Credential filter on response      │
  │                                    │    (Invariant #1)                      │
  │                                    │ 10. Return filtered response           │
  │ ◀──────────────────────────────────│                                       │
```

### Google OAuth Token Refresh

Google APIs require OAuth 2.0 access tokens that expire hourly. The Worker manages the refresh flow — the Sandbox never sees the refresh token.

**Secrets stored:**
- `GOOGLE_CLIENT_ID` — OAuth client ID
- `GOOGLE_CLIENT_SECRET` — OAuth client secret
- `GOOGLE_REFRESH_TOKEN` — Long-lived refresh token

**Token cache (KV):**
- Key: `google-access-token`
- Value: `{ token: string, expires_at: number }`
- TTL: 3300 seconds (55 minutes — 5-minute buffer before 1-hour expiry)

```typescript
async function getGoogleAccessToken(env: Env): Promise<string> {
  // Check KV cache first
  const cached = await env.KV.get("google-access-token", "json");
  if (cached && cached.expires_at > Date.now()) {
    return cached.token;
  }

  // Refresh using Workers Secrets
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
  });

  const data = await response.json();

  // Cache with 55-minute TTL
  await env.KV.put(
    "google-access-token",
    JSON.stringify({
      token: data.access_token,
      expires_at: Date.now() + 3300_000,
    }),
    { expirationTtl: 3300 }
  );

  return data.access_token;
}
```

### SSRF Guard (Invariant #8)

Every outbound request from the egress proxy is validated before forwarding:

```typescript
function validateEgressDestination(url: URL): void {
  // Block private IP ranges
  const blockedCIDRs = [
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
    "127.0.0.0/8", "169.254.0.0/16", "0.0.0.0/8",
    "::1/128", "fc00::/7", "fe80::/10",
  ];

  // Block metadata endpoints
  const blockedHosts = [
    "metadata.google.internal",
    "169.254.169.254",
  ];

  // Block non-HTTPS (except localhost for dev)
  if (url.protocol !== "https:") {
    throw new EgressError("Only HTTPS destinations allowed");
  }

  // Validate against blocked ranges and hosts
  // DNS rebinding prevention: resolve hostname, check resolved IP
}
```

### Credential Filter on Responses (Invariant #1)

Before any external API response reaches the Sandbox, the Worker strips credential patterns:

```typescript
const CREDENTIAL_PATTERNS = [
  /xox[baprs]-[0-9a-zA-Z-]{10,}/g,           // Slack tokens
  /ghp_[0-9a-zA-Z]{36}/g,                     // GitHub PATs
  /sk-[a-zA-Z0-9]{32,}/g,                     // OpenAI/Anthropic keys
  /AIza[0-9A-Za-z_-]{35}/g,                   // Google API keys
  /ya29\.[0-9A-Za-z_-]+/g,                    // Google OAuth tokens
  /MOLTWORKER_PLACEHOLDER_[A-Z_]+/g,          // Our own placeholders (leak prevention)
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,  // UUIDs that look like tokens
];

function filterCredentials(text: string): string {
  let filtered = text;
  for (const pattern of CREDENTIAL_PATTERNS) {
    filtered = filtered.replace(pattern, "[CREDENTIAL_REDACTED]");
  }
  return filtered;
}
```

> **Note**: The credential patterns list should be a single source of truth, ported from Sentinel's `credential-patterns.ts`. The patterns above are illustrative — the implementation file should be comprehensive.

---

## 4. Daily Briefing Pipeline

The daily briefing is the primary workflow. It runs on a Cron Trigger at 11:30 UTC (7:30 AM EDT / 6:30 AM EST) and follows a 5-phase agent loop adapted from the OpenAI Equip pattern. During EST (winter), the briefing arrives at 6:30 AM — acceptable for MVP; DST-aware adjustment is fast-follow.

### Phase Overview

```
Cron Trigger (11:30 UTC)
  │
  ▼
Phase 1: PRE-FETCH (Worker)
  │  Worker fetches HN AI news via Algolia API (no auth required)
  │  Worker reads current tasks from D1
  │  Worker archives completed tasks in D1
  │  Duration: ~2 seconds
  │
  ▼
Phase 2: COMPREHENSIVE UPDATE (Sandbox)
  │  Sandbox runs OpenClaw agent with comprehensive_update prompt
  │  Agent calls JIRA, Granola, Gmail, Calendar, Slack via egress proxy
  │  Agent outputs structured JSON (comprehensive update data)
  │  Duration: ~60-90 seconds (multiple API calls)
  │
  ▼
Phase 3: TRIAGE (Worker)
  │  Worker validates comprehensive update JSON (Zod schema)
  │  Worker applies task mutations to D1
  │  Worker stores comprehensive update in D1/R2
  │  Duration: ~1 second
  │
  ▼
Phase 4: BRIEFING SYNTHESIS (Sandbox)
  │  Sandbox runs OpenClaw agent with daily_briefing prompt
  │  Agent reads comprehensive update data + D1 tasks (via Worker)
  │  Agent calls Calendar + Gmail for today's events + newsletters
  │  Agent produces Slack mrkdwn briefing message
  │  Duration: ~30-45 seconds
  │
  ▼
Phase 5: DELIVERY (Worker)
  │  Worker posts briefing to Slack (real token — never in Sandbox)
  │  Worker stores session reference in D1 (for interactive follow-up)
  │  Worker archives comprehensive update to R2
  │  Duration: ~1 second
```

### Phase 1: HN News Pre-Fetch

The Worker fetches AI/ML news from the HN Algolia API (no API key required). This is ported from `gather_ai_news.py`.

**API endpoint**: `https://hn.algolia.com/api/v1/search`

**Query terms** (searched sequentially): `AI`, `LLM`, `GPT`, `machine learning`, `Claude`, `OpenAI`

**Parameters per query**: `?query={term}&tags=story&numericFilters=created_at_i>{24h_ago_unix}&hitsPerPage=15`

**Processing**:
1. Deduplicate by title (case-insensitive), keeping higher-scoring version
2. Filter: min 5 points
3. Sort by points descending
4. Limit to top 15 stories

**Output schema** (stored in-memory, passed to Phase 4):
```typescript
interface HNStory {
  title: string;
  url: string;
  points: number;
  hn_id: string;
}

// Passed to Phase 4 as context.ai_news: HNStory[]
```

### Phase 2: Comprehensive Update — Prompt Adaptation

The existing `comprehensive_update.md` prompt (265 lines, 10 steps) is ported with these adaptations:

| productivity-hub Pattern | moltworker Adaptation |
|--------------------------|----------------------|
| `getAccessibleAtlassianResources` (MCP) | `POST /api/sandbox/proxy` → `https://{cloud}.atlassian.net/rest/api/3/…` |
| `searchJiraIssuesUsingJql` (MCP) | Egress proxy → Atlassian REST API with JQL |
| `list_meetings` / `get_meetings` (Granola MCP) | Egress proxy → Granola API |
| `gmail_search_messages` / `gmail_read_message` (Gmail MCP) | Egress proxy → Gmail API (`/gmail/v1/users/me/messages`) |
| `gcal_list_events` (Calendar MCP) | Egress proxy → Calendar API (`/calendar/v3/calendars/primary/events`) |
| `slack_search_public_and_private` (Slack MCP) | Egress proxy → Slack API (`/api/search.messages`) |
| `Read` tool for local files | Worker provides task data from D1 via internal API |
| `Glob` for memory files | Skipped for MVP (no Obsidian/memory) |

**Tool budget caps** (carried from productivity-hub):
- Slack: max 3 search calls
- Gmail: max 5 search + 10 read calls
- JIRA: 2 JQL queries per project (4 total)
- Calendar: 1 list call (next 7 days)
- Granola: 1 list + N get calls (N = meetings found, max 10)

**Output**: The Sandbox produces the same JSON structure as the current `comprehensive_update.json`, validated by Zod schemas (Section 11).

### Phase 4: Briefing Synthesis — Prompt Adaptation

The existing `daily_briefing.md` prompt (126 lines, 7 steps) is ported with these adaptations:

| productivity-hub Pattern | moltworker Adaptation |
|--------------------------|----------------------|
| Read `TASKS.md` | Worker reads D1 `tasks` table, returns as structured data |
| Read `data/ai_news.json` | Worker passes pre-fetched HN news from Phase 1 |
| Read `data/comprehensive_update.json` | Worker passes Phase 2 output |
| Read `data/<external-data>.json` | Skipped for MVP (<external-project> is local) |
| `gcal_list_events` (today) | Egress proxy → Calendar API |
| `gmail_search_messages` (newsletters) | Egress proxy → Gmail API |

**Output**: Slack mrkdwn text, max 3000 characters, following the existing format:
```
*Your Day Ahead | {weekday}, {month}/{day}/{year}*

Happy {weekday}, Will! Here's your daily brief.

*Calendar*
- {time} {event title} ({attendees}) | {link}

*Top of Mind*
- {prioritized task descriptions}

*AI/ML News*
- <{url}|{title}> (HN {points}pts)

*JIRA*
_{project}:_ {count} open
- [{key}] {summary} ({status})

*Meeting Follow-ups*
- {action item} (from {meeting}, {date})

*Pipeline Updates*
- {company}: {summary} ({date})

*Housekeeping*
- {suggested action}
```

### Phase 5: Delivery — Slack Write Path

The Worker posts the briefing directly to Slack using the real bot token. The Sandbox never writes to Slack.

```typescript
async function deliverBriefing(message: string, env: Env): Promise<void> {
  const response = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      channel: env.SLACK_BRIEFING_CHANNEL,
      text: message,
      unfurl_links: false,
    }),
  });

  const result = await response.json();
  if (!result.ok) {
    throw new DeliveryError(`Slack API error: ${result.error}`);
  }
}
```

---

## 5. Slack Integration (Webhook Mode)

### Migration: Socket Mode → Events API

| productivity-hub | moltworker |
|-----------------|------------|
| `slack_responder.py` (Socket Mode, always-on daemon) | Stateless Worker (Slack Events API webhooks) |
| `slack_bolt` Python SDK | Direct Slack Web API via `fetch()` |
| `claude -p --resume <session_id>` | Sandbox with session context from D1 |
| `briefing_session.json` file | D1 `sessions` table |
| `launchd` KeepAlive process | Cloudflare Worker (serverless, no process management) |

### Event Subscriptions

Slack app configuration:
- **Request URL**: `https://{worker-domain}/api/slack/events`
- **Event subscriptions**: `message.im` (DMs to the bot)
- **Bot scopes**: `chat:write`, `im:history`, `im:read`, `im:write`, `search:read`
- **Signing secret**: stored as Workers Secret `SLACK_SIGNING_SECRET`

### Message Flow

```
User DMs bot in Slack
  │
  ▼
Slack sends POST /api/slack/events
  │
  ▼
Worker: slackVerifyMiddleware (signing secret validation)
  │
  ▼
Worker: auditMiddleware (log to D1)
  │
  ▼
Worker: Acknowledge 200 immediately (3-second rule)
  │
  ▼
ctx.waitUntil():
  │
  ├── Load session from D1 (conversation history + briefing context)
  │
  ├── If session expired (>8h) or missing: create new session
  │
  ├── Start Sandbox with session context
  │   └── Sandbox: OpenClaw agent processes user question
  │       └── Agent may call Calendar, Gmail via egress proxy
  │
  ├── Receive Sandbox response
  │
  ├── Worker posts reply to Slack (real token, Invariant #1 credential filter)
  │
  └── Update session in D1 (append conversation turn)
```

### Session Management

Sessions link interactive follow-up messages to their briefing context:

```typescript
interface Session {
  id: string;              // UUID
  user_id: string;         // Slack user ID
  briefing_date: string;   // ISO date of the associated briefing
  created_at: string;      // ISO timestamp
  expires_at: string;      // created_at + 8 hours
  conversation: Turn[];    // Conversation history
  briefing_summary: string; // Condensed briefing context for agent prompt
}

interface Turn {
  role: "user" | "assistant";
  content: string;
  timestamp: string;
}
```

### Authorized User Guard

Only the configured user can interact with the bot (carried from `slack_responder.py`):

```typescript
const AUTHORIZED_USER_ID = env.SLACK_AUTHORIZED_USER; // "<your-slack-authorized-user-id>"

function shouldHandleMessage(event: SlackMessageEvent): boolean {
  if (event.channel_type !== "im") return false;
  if (event.bot_id) return false;
  if (event.user !== AUTHORIZED_USER_ID) return false;
  if (!event.text?.trim()) return false;
  return true;
}
```

---

## 6. Task Management (D1)

### Schema

```sql
-- Core task tracker (replaces TASKS.md)
CREATE TABLE tasks (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  section    TEXT NOT NULL CHECK (section IN ('active', 'waiting_on', 'someday', 'done')),
  text       TEXT NOT NULL,
  priority   INTEGER DEFAULT 0,       -- Higher = more important
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  done_at    TEXT,                     -- Set when moved to 'done'
  metadata   TEXT DEFAULT '{}'         -- JSON blob for flexible fields
);

CREATE INDEX idx_tasks_section ON tasks(section);
CREATE INDEX idx_tasks_updated ON tasks(updated_at DESC);

-- Session tracking for interactive follow-up
CREATE TABLE sessions (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL,
  briefing_date    TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at       TEXT NOT NULL,
  conversation     TEXT NOT NULL DEFAULT '[]',   -- JSON array of Turn objects
  briefing_summary TEXT DEFAULT ''
);

CREATE INDEX idx_sessions_user ON sessions(user_id, created_at DESC);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

-- Append-only audit log (Invariant #2)
CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  TEXT NOT NULL,
  timestamp   TEXT NOT NULL DEFAULT (datetime('now')),
  action      TEXT NOT NULL,            -- e.g., 'egress_call', 'briefing_trigger', 'slack_event'
  actor       TEXT NOT NULL,            -- 'worker', 'sandbox', 'cron', 'user:<slack_id>'
  details     TEXT NOT NULL DEFAULT '{}', -- JSON with action-specific data
  prev_hash   TEXT,                     -- SHA-256 of previous entry (Invariant #7, future)
  entry_hash  TEXT                      -- SHA-256 of this entry
);

CREATE INDEX idx_audit_timestamp ON audit_log(timestamp DESC);
CREATE INDEX idx_audit_request ON audit_log(request_id);

-- Credential binding metadata (not the secrets themselves)
CREATE TABLE credentials_meta (
  service       TEXT PRIMARY KEY,       -- e.g., 'atlassian', 'google', 'slack', 'granola'
  bound_domains TEXT NOT NULL,          -- JSON array of allowed domains
  placeholder   TEXT NOT NULL,          -- Placeholder token prefix
  auth_type     TEXT NOT NULL,          -- 'bearer', 'basic', 'query_param'
  last_used     TEXT,
  notes         TEXT DEFAULT ''
);
```

### Task Mutations from Comprehensive Update

Phase 3 applies mutations from the comprehensive update to D1. The mutation types map from the existing prompt:

```typescript
type TaskMutation =
  | { type: "move"; task_substring: string; from_section: string; to_section: string; new_text: string }
  | { type: "update"; task_substring: string; new_text: string }
  | { type: "add"; section: string; text: string };

async function applyTaskMutations(
  db: D1Database,
  mutations: TaskMutation[]
): Promise<ApplyResult[]> {
  const results: ApplyResult[] = [];

  for (const mutation of mutations) {
    switch (mutation.type) {
      case "move": {
        const stmt = db.prepare(
          "UPDATE tasks SET section = ?, text = ?, updated_at = datetime('now') WHERE text LIKE ? AND section = ?"
        );
        const result = await stmt.bind(
          mutation.to_section, mutation.new_text,
          `%${mutation.task_substring}%`, mutation.from_section
        ).run();
        results.push({ mutation, affected: result.meta.changes });
        break;
      }
      case "update": {
        const stmt = db.prepare(
          "UPDATE tasks SET text = ?, updated_at = datetime('now') WHERE text LIKE ?"
        );
        const result = await stmt.bind(mutation.new_text, `%${mutation.task_substring}%`).run();
        results.push({ mutation, affected: result.meta.changes });
        break;
      }
      case "add": {
        const stmt = db.prepare(
          "INSERT INTO tasks (section, text) VALUES (?, ?)"
        );
        await stmt.bind(mutation.section, mutation.text).run();
        results.push({ mutation, affected: 1 });
        break;
      }
    }
  }

  return results;
}
```

### One-Time Migration: TASKS.md → D1

A setup script parses the existing `TASKS.md` and inserts tasks into D1:

```bash
# Run once during initial deployment
wrangler d1 execute moltworker-db --file=migrations/001_initial_schema.sql
node scripts/migrate-tasks.ts --tasks-file ~/Code/productivity-hub/TASKS.md
```

---

## 7. Security Framework (Tier 1)

MVP enforces 5 of the 12 Sentinel invariants. These are non-negotiable — every PR must maintain them.

### Invariant Matrix

| # | Invariant | Enforcement Point | Mechanism | Test Strategy |
|---|-----------|-------------------|-----------|---------------|
| **1** | No credentials in agent-visible output | `egressProxyHandler` response path | `CredentialFilter.filter(responseBody)` — regex patterns strip tokens before Sandbox sees response | Unit: known token patterns; Integration: inject token in mock API response, verify stripped |
| **2** | All tool calls audited | `auditMiddleware` + `egressProxyHandler` | Every request logged to D1 `audit_log` before processing; every egress call logged with URL, method, service, timestamp | Unit: middleware writes log entry; Integration: full request → verify D1 row |
| **3** | Blocked tool categories enforced | `toolClassifier` in egress proxy | Budget caps per service per pipeline run; dangerous operations denied | Unit: cap enforcement; Integration: exceed cap → 429 response |
| **6** | Policy frozen at startup | `policyFreezeMiddleware` | `Object.freeze()` on config object on first `fetch()` invocation; middleware rejects requests if config mutated | Unit: freeze verification; Integration: attempt mutation → throw |
| **8** | SSRF blocked | `ssrfGuard` in egress proxy | IP range checks, DNS resolution validation, protocol enforcement (HTTPS only), metadata endpoint blocking | Unit: blocked IP ranges; Integration: attempt private IP → 403 |

### Invariant Enforcement Detail

#### Invariant #1: Credential Filter

```typescript
// src/security/credential-filter.ts
// Single source of truth for credential patterns

export class CredentialFilter {
  private static readonly PATTERNS: RegExp[] = [
    /xox[baprs]-[0-9a-zA-Z-]{10,}/g,           // Slack
    /ghp_[0-9a-zA-Z]{36}/g,                     // GitHub
    /sk-[a-zA-Z0-9]{32,}/g,                     // OpenAI/Anthropic
    /AIza[0-9A-Za-z_-]{35}/g,                   // Google API keys
    /ya29\.[0-9A-Za-z_-]+/g,                    // Google OAuth
    /ATATT[0-9A-Za-z_+/=-]{20,}/g,             // Atlassian API tokens
    /MOLTWORKER_PLACEHOLDER_[A-Z_]+/g,          // Own placeholders
    // ... comprehensive list ported from Sentinel
  ];

  static filter(text: string): string {
    let result = text;
    for (const pattern of CredentialFilter.PATTERNS) {
      result = result.replace(pattern, "[REDACTED]");
    }
    return result;
  }

  static containsCredential(text: string): boolean {
    return CredentialFilter.PATTERNS.some(p => p.test(text));
  }
}
```

#### Invariant #3: Tool Classifier with Budget Caps

```typescript
// src/security/tool-classifier.ts

interface BudgetConfig {
  [service: string]: {
    [operation: string]: number;  // Max calls per pipeline run
  };
}

const BUDGET_CAPS: BudgetConfig = {
  slack:     { search: 3 },
  gmail:     { search: 5, read: 10 },
  jira:      { search: 4 },
  calendar:  { list: 1 },
  granola:   { list: 1, get: 10 },
};

export class ToolClassifier {
  private usage: Map<string, number> = new Map();

  checkBudget(service: string, operation: string): void {
    const key = `${service}:${operation}`;
    const current = this.usage.get(key) ?? 0;
    const cap = BUDGET_CAPS[service]?.[operation];

    if (cap !== undefined && current >= cap) {
      throw new BudgetExceededError(
        `Budget exceeded for ${key}: ${current}/${cap}`
      );
    }

    this.usage.set(key, current + 1);
  }
}
```

#### Invariant #6: Policy Freeze

```typescript
// src/middleware/policy-freeze.ts

let frozen = false;
let policyConfig: Readonly<PolicyConfig> | null = null;

export const policyFreezeMiddleware: MiddlewareHandler = async (c, next) => {
  if (!frozen) {
    policyConfig = Object.freeze({
      budgetCaps: { ...BUDGET_CAPS },
      credentialBindings: await loadBindings(c.env),
      blockedCategories: [...BLOCKED_CATEGORIES],
    });
    frozen = true;
  }

  c.set("policy", policyConfig);
  await next();
};
```

### Deferred Invariants (Post-MVP)

| # | Invariant | Why Deferred | Planned Wave |
|---|-----------|-------------|--------------|
| 4 | Memory size caps | No memory/context persistence in MVP | Wave 6+ |
| 5 | No credentials in memory | No memory persistence in MVP | Wave 6+ |
| 7 | Tamper-evident audit | Hash chain adds complexity; D1 append-only is sufficient for MVP | Wave 5 |
| 9 | Per-session rate limiting | AI Gateway handles model rate limiting; per-session tracking is fast-follow | Wave 5 |
| 10 | PII scrubbed from outbound | Requires NER or pattern matching beyond credentials; fast-follow | Wave 5 |
| 11 | Loop guard | Low risk in cron-triggered pipeline; add for interactive mode | Wave 4 |
| 12 | Path whitelist | Sandbox filesystem is already constrained by container policy | Wave 6+ |

---

## 8. Credential Management

### Workers Secrets Inventory

All secrets provisioned via `wrangler secret put <NAME>`:

| Secret Name | Service | Description |
|-------------|---------|-------------|
| `ATLASSIAN_API_TOKEN` | JIRA | API token for Atlassian REST API |
| `ATLASSIAN_EMAIL` | JIRA | Account email for Basic auth |
| `GOOGLE_CLIENT_ID` | Google | OAuth 2.0 client ID |
| `GOOGLE_CLIENT_SECRET` | Google | OAuth 2.0 client secret |
| `GOOGLE_REFRESH_TOKEN` | Google | Long-lived refresh token |
| `SLACK_BOT_TOKEN` | Slack | Bot user OAuth token (`xoxb-…`) |
| `SLACK_SIGNING_SECRET` | Slack | Request verification signing secret |
| `GRANOLA_API_KEY` | Granola | API key for meeting notes |
| `SANDBOX_AUTH_TOKEN` | Internal | Shared secret for Sandbox → Worker auth |
| `CLOUDFLARE_ACCESS_AUD` | Internal | CF Access JWT audience tag |

### Secret Provisioning Script

```bash
#!/bin/bash
# scripts/setup-secrets.sh
# Run once per environment. Interactive — prompts for each value.

set -euo pipefail

SECRETS=(
  ATLASSIAN_API_TOKEN
  ATLASSIAN_EMAIL
  GOOGLE_CLIENT_ID
  GOOGLE_CLIENT_SECRET
  GOOGLE_REFRESH_TOKEN
  SLACK_BOT_TOKEN
  SLACK_SIGNING_SECRET
  GRANOLA_API_KEY
  SANDBOX_AUTH_TOKEN
  CLOUDFLARE_ACCESS_AUD
)

for secret in "${SECRETS[@]}"; do
  echo "Setting $secret..."
  wrangler secret put "$secret"
done

echo "All secrets configured."
```

### KV-Stored Configuration

Non-secret configuration stored in KV namespace `MOLTWORKER_KV`:

| Key | Value Type | Description |
|-----|-----------|-------------|
| `credential-bindings` | JSON | Maps services → bound domains (read at policy freeze) |
| `google-access-token` | JSON | Cached OAuth access token + expiry |
| `briefing-config` | JSON | Briefing channel, timezone, feature flags |
| `atlassian-cloud-id` | string | Atlassian cloud instance ID (discovered once) |

---

## 9. Multi-Sandbox Architecture

The Worker routes requests to different Sandbox types. MVP implements only `productivity-agent`; the routing infrastructure supports adding `claude-code-agent` without architectural changes.

### Sandbox Configuration

```typescript
// src/types.ts

interface SandboxConfig {
  type: "productivity-agent" | "claude-code-agent";
  image: string;          // Container image reference
  timeout: number;        // Max execution time in seconds
  memory: number;         // Memory limit in MB
  env: Record<string, string>;  // Environment variables (placeholders only)
}

const SANDBOX_CONFIGS: Record<string, SandboxConfig> = {
  "productivity-agent": {
    type: "productivity-agent",
    image: "moltworker/productivity-agent:latest",
    timeout: 180,         // 3 minutes for comprehensive update
    memory: 256,
    env: {
      EXECUTOR_URL: "http://worker/api/sandbox/proxy",
      SANDBOX_AUTH_TOKEN: "MOLTWORKER_PLACEHOLDER_SANDBOX_AUTH",
    },
  },
  "claude-code-agent": {
    type: "claude-code-agent",
    image: "moltworker/claude-code-agent:latest",
    timeout: 600,         // 10 minutes for code generation
    memory: 512,
    env: {
      EXECUTOR_URL: "http://worker/api/sandbox/proxy",
      SANDBOX_AUTH_TOKEN: "MOLTWORKER_PLACEHOLDER_SANDBOX_AUTH",
    },
  },
};
```

### Sandbox Router

```typescript
// src/services/sandbox-router.ts

export class SandboxRouter {
  async dispatch(
    type: SandboxConfig["type"],
    prompt: string,
    context: Record<string, unknown>,
    env: Env,
  ): Promise<SandboxResult> {
    const config = SANDBOX_CONFIGS[type];
    if (!config) {
      throw new Error(`Unknown sandbox type: ${type}`);
    }

    // Start sandbox container via CF Sandbox SDK
    const sandbox = await env.SANDBOX.create(config);

    // Send prompt + context to sandbox
    const result = await sandbox.execute({
      prompt,
      context,
      timeout: config.timeout * 1000,
    });

    return result;
  }
}
```

> **Note**: The Sandbox SDK API is illustrative. The actual API depends on Cloudflare's Sandbox SDK maturity — verify during Wave 1. If the SDK is not yet available, mock the Sandbox interface and test with a local OpenClaw process.

---

## 10. Deployment Configuration

### wrangler.toml

```toml
name = "moltworker"
main = "src/worker.ts"
compatibility_date = "2026-03-15"
compatibility_flags = ["nodejs_compat"]

[triggers]
crons = ["30 11 * * *"]  # 11:30 UTC = 7:30 AM EDT / 6:30 AM EST

[[d1_databases]]
binding = "DB"
database_name = "moltworker-db"
database_id = ""  # Filled after `wrangler d1 create moltworker-db`

[[r2_buckets]]
binding = "R2"
bucket_name = "moltworker-storage"

[[kv_namespaces]]
binding = "KV"
id = ""  # Filled after `wrangler kv namespace create MOLTWORKER_KV`

[ai]
binding = "AI_GATEWAY"

[vars]
ENVIRONMENT = "production"
SLACK_BRIEFING_CHANNEL = ""          # DM channel ID for briefing delivery
SLACK_AUTHORIZED_USER = "<your-slack-authorized-user-id>"
```

### Slack App Configuration

**OAuth & Permissions (Bot Token Scopes):**
- `chat:write` — Post briefing messages
- `im:history` — Read DM history for context
- `im:read` — Access DM channel info
- `im:write` — Open DMs with users
- `search:read` — Search messages (for comprehensive update)

**Event Subscriptions:**
- Request URL: `https://{worker}.workers.dev/api/slack/events`
- Subscribe to bot events: `message.im`

**Interactivity & Shortcuts:**
- Request URL: `https://{worker}.workers.dev/api/slack/interact`

---

## 11. Validation (Zod Schemas)

Port of `validate_update_schema.py` (252 lines) to Zod. These schemas validate all data flowing between phases.

### Comprehensive Update Schema

```typescript
// src/schemas/comprehensive-update.ts
import { z } from "zod";

const JiraIssueSchema = z.object({
  key: z.string(),
  summary: z.string().max(100),
  status: z.string(),
  type: z.enum(["Story", "Task", "Bug", "Epic", "Subtask"]),
  priority: z.string(),
  updated: z.string(),  // ISO date
});

const JiraProjectSchema = z.object({
  project_key: z.string(),
  issues: z.array(JiraIssueSchema),
  total_count: z.number().int().nonnegative(),
});

const GranolaMeetingSchema = z.object({
  title: z.string(),
  date: z.string(),
  attendees: z.array(z.string()),
  action_items: z.array(z.string()),
  key_decisions: z.array(z.string()),
});

const GmailEmailSchema = z.object({
  company: z.string(),
  sender: z.string(),
  subject: z.string(),
  date: z.string(),
  summary: z.string(),
  action_required: z.boolean(),
});

const CalendarEventSchema = z.object({
  title: z.string(),
  date: z.string(),
  attendees: z.array(z.string()),
  is_interview: z.boolean(),
});

const InterviewEventSchema = CalendarEventSchema.extend({
  company: z.string(),
  has_prep_notes: z.boolean(),
  has_prep_task: z.boolean(),
});

const SlackNoteSchema = z.object({
  text: z.string().max(200),
  date: z.string(),
});

const TaskMutationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("move"),
    task_substring: z.string(),
    from_section: z.string(),
    to_section: z.string(),
    new_text: z.string(),
  }),
  z.object({
    type: z.literal("update"),
    task_substring: z.string(),
    new_text: z.string(),
  }),
  z.object({
    type: z.literal("add"),
    section: z.string(),
    text: z.string(),
  }),
]);

const TriageSchema = z.object({
  stale_tasks: z.array(z.object({
    task: z.string(),
    section: z.string(),
    reason: z.string(),
  })),
  memory_gaps: z.array(z.object({
    entity: z.string(),
    type: z.enum(["person", "company", "term"]),
    source: z.string(),
    gap: z.string(),
  })),
  jira_tasks_sync: z.array(z.object({
    item: z.string(),
    source: z.enum(["jira", "tasks"]),
    detail: z.string(),
  })),
  action_items_from_meetings: z.array(z.object({
    action: z.string(),
    meeting: z.string(),
    date: z.string(),
  })),
  email_task_mismatches: z.array(z.object({
    email_summary: z.string(),
    company: z.string(),
    tasks_md_state: z.string(),
    mismatch: z.string(),
  })),
  calendar_task_mismatches: z.array(z.object({
    event: z.string(),
    date: z.string(),
    company: z.string(),
    tasks_md_state: z.string(),
    mismatch: z.string(),
  })),
  slack_action_items: z.array(z.object({
    text: z.string(),
    date: z.string(),
    channel: z.enum(["self_dm", "productivity_hub"]),
    in_tasks_md: z.boolean(),
  })),
  task_mutations: z.array(TaskMutationSchema).optional(),
  suggested_actions: z.array(z.string()),
});

export const ComprehensiveUpdateSchema = z.object({
  updated_at: z.string(),
  data: z.object({
    jira: z.object({
      deep_agent_one: JiraProjectSchema,
      aibydesign: JiraProjectSchema,
      suspected_duplicates: z.array(z.object({
        issue_a: z.string(),
        issue_b: z.string(),
        similarity: z.string(),
      })),
    }),
    granola: z.object({
      meetings: z.array(GranolaMeetingSchema),
    }),
    gmail: z.object({
      pipeline_emails: z.array(GmailEmailSchema),
      ats_emails: z.array(GmailEmailSchema),
      queries_run: z.array(z.string()),
      total_messages_scanned: z.number().int().nonnegative(),
    }),
    calendar: z.object({
      upcoming_events: z.array(CalendarEventSchema),
      interview_events: z.array(InterviewEventSchema),
      window: z.string(),
    }),
    slack: z.object({
      personal_notes: z.array(SlackNoteSchema),
      productivity_hub_messages: z.array(SlackNoteSchema),
      queries_run: z.array(z.string()),
      total_messages_scanned: z.number().int().nonnegative(),
    }),
    obsidian: z.object({
      recent_changes: z.array(z.object({
        title: z.string(),
        folder: z.string(),
        modified: z.string(),
      })),
    }),
    triage: TriageSchema,
  }),
});

export type ComprehensiveUpdate = z.infer<typeof ComprehensiveUpdateSchema>;
```

### Egress Request/Response Schemas

```typescript
// src/schemas/egress.ts

export const EgressRequestSchema = z.object({
  url: z.string().url(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  headers: z.record(z.string()).optional(),
  body: z.unknown().optional(),
});

export const EgressResponseSchema = z.object({
  status: z.number().int(),
  headers: z.record(z.string()),
  body: z.unknown(),
  filtered: z.boolean(),  // True if credential filter modified the response
});
```

### Slack Event Schemas

```typescript
// src/schemas/slack.ts

export const SlackEventCallbackSchema = z.object({
  type: z.literal("event_callback"),
  token: z.string(),
  team_id: z.string(),
  event: z.object({
    type: z.literal("message"),
    channel_type: z.string(),
    user: z.string().optional(),
    bot_id: z.string().optional(),
    text: z.string().optional(),
    ts: z.string(),
    channel: z.string(),
  }),
  event_id: z.string(),
  event_time: z.number(),
});

export const SlackUrlVerificationSchema = z.object({
  type: z.literal("url_verification"),
  challenge: z.string(),
  token: z.string(),
});

export const SlackEventSchema = z.discriminatedUnion("type", [
  SlackEventCallbackSchema,
  SlackUrlVerificationSchema,
]);
```

---

## 12. Project Structure

```
src/
├── worker.ts                          # Hono app, route registration, cron handler
├── types.ts                           # Env bindings, shared types, SandboxConfig
│
├── middleware/
│   ├── request-id.ts                  # UUID per request
│   ├── audit.ts                       # D1 audit logging (Invariant #2)
│   ├── policy-freeze.ts              # Object.freeze() config (Invariant #6)
│   ├── slack-verify.ts               # Slack signing secret verification
│   ├── zero-trust.ts                 # CF Access JWT validation
│   └── sandbox-auth.ts              # Shared token for Sandbox → Worker
│
├── handlers/
│   ├── slack-events.ts               # POST /api/slack/events
│   ├── slack-interact.ts             # POST /api/slack/interact
│   ├── briefing.ts                   # POST /api/briefing/trigger
│   ├── egress-proxy.ts               # POST /api/sandbox/proxy
│   ├── health.ts                     # GET /api/health
│   └── scheduled.ts                  # Cron handler (5-phase briefing pipeline)
│
├── security/
│   ├── credential-filter.ts          # Regex patterns, filter() (Invariant #1)
│   ├── credential-patterns.ts        # Single source of truth for all patterns
│   ├── ssrf-guard.ts                 # IP range checks, DNS rebinding prevention (Invariant #8)
│   └── tool-classifier.ts           # Budget caps per service (Invariant #3)
│
├── services/
│   ├── sandbox-router.ts             # Dispatch to Sandbox by type
│   ├── google-oauth.ts               # Token refresh, KV cache
│   ├── audit-logger.ts              # D1 write helper
│   ├── task-manager.ts              # D1 CRUD for tasks table
│   └── session-manager.ts           # D1 CRUD for sessions table
│
├── prompts/
│   ├── comprehensive-update.ts       # Ported from comprehensive_update.md
│   └── daily-briefing.ts            # Ported from daily_briefing.md
│
└── schemas/
    ├── comprehensive-update.ts       # Zod schema for update JSON
    ├── egress.ts                     # Egress request/response schemas
    ├── slack.ts                      # Slack event payload schemas
    └── tasks.ts                      # Task mutation schemas
```

### Non-Source Files

```
migrations/
├── 001_initial_schema.sql            # D1 schema (tasks, sessions, audit_log, credentials_meta)
└── 002_seed_credential_bindings.sql  # Initial credential binding metadata

scripts/
├── setup-secrets.sh                  # Interactive secret provisioning
└── migrate-tasks.ts                 # One-time TASKS.md → D1 migration

test/
├── unit/
│   ├── credential-filter.test.ts
│   ├── ssrf-guard.test.ts
│   ├── tool-classifier.test.ts
│   ├── policy-freeze.test.ts
│   ├── task-manager.test.ts
│   ├── google-oauth.test.ts
│   └── schemas.test.ts
├── integration/
│   ├── egress-proxy.test.ts
│   ├── slack-events.test.ts
│   ├── briefing-pipeline.test.ts
│   └── audit-logging.test.ts
└── fixtures/
    ├── comprehensive-update.json     # Valid fixture
    ├── slack-event.json              # Slack event payload
    └── egress-responses/             # Mock API responses with embedded tokens

wrangler.toml
biome.json
tsconfig.json
package.json
vitest.config.ts
```

---

## 13. Implementation Waves

### Wave 1: Foundation (Week 1-2)

**Goal**: Deployable Worker skeleton with security primitives and D1 schema.

- [ ] Bootstrap: `wrangler init`, Hono, Biome, Vitest, tsconfig (strict)
- [ ] D1 schema: `001_initial_schema.sql` — all 4 tables
- [ ] Middleware: requestId, audit, policyFreeze
- [ ] Security: credential-filter, ssrf-guard, tool-classifier
- [ ] Schemas: comprehensive-update (Zod port), egress, tasks
- [ ] Types: Env bindings, SandboxConfig, shared types
- [ ] Health endpoint: `GET /api/health`
- [ ] Tests: unit tests for all security primitives + schemas
- [ ] Verify: `wrangler dev` starts, health endpoint responds, D1 schema applied

**Sandbox SDK Check**: During this wave, verify the Cloudflare Sandbox SDK API. If not yet available, define a `SandboxInterface` and implement a mock for Waves 1-2.

### Wave 2: Egress Proxy + External APIs (Week 2-3)

**Goal**: Worker can proxy requests to all 4 external services with credential injection.

- [ ] Egress proxy handler: `/api/sandbox/proxy`
- [ ] Credential binding loader from KV
- [ ] Domain-scoped credential injection (Atlassian, Slack, Granola)
- [ ] Google OAuth: refresh token flow, KV-cached access token
- [ ] SSRF guard integration in egress handler
- [ ] Credential filter on all responses
- [ ] Sandbox auth middleware
- [ ] Budget cap enforcement per pipeline run
- [ ] Tests: integration tests for each service's credential flow
- [ ] Tests: SSRF rejection, cross-service injection rejection, budget enforcement
- [ ] Verify: egress proxy works for all 4 services (manual test with curl)

### Wave 3: Briefing Pipeline (Week 3-4)

**Goal**: Daily briefing runs on cron, produces Slack message.

- [ ] Port `comprehensive_update.md` prompt → TypeScript template
- [ ] Port `daily_briefing.md` prompt → TypeScript template
- [ ] Sandbox router: dispatch to `productivity-agent`
- [ ] Scheduled handler: 5-phase pipeline orchestration
- [ ] Phase 1: HN news fetch, D1 task read
- [ ] Phase 2: Sandbox → comprehensive update via egress proxy
- [ ] Phase 3: Validate output (Zod), apply task mutations to D1
- [ ] Phase 4: Sandbox → briefing synthesis
- [ ] Phase 5: Post to Slack (Worker-side, real token)
- [ ] Cron Trigger configuration
- [ ] Tests: pipeline phases with mocked Sandbox
- [ ] Verify: manual trigger via `/api/briefing/trigger` produces correct Slack message

### Wave 4: Slack Interactive (Week 4-5)

**Goal**: User can DM the bot and get contextual follow-up responses.

- [ ] Slack Events API handler: `/api/slack/events`
- [ ] Slack signing secret verification middleware
- [ ] Session management: create, load, expire (D1)
- [ ] Message routing: authorized user guard, bot message filter
- [ ] `ctx.waitUntil()` async processing pattern
- [ ] Sandbox dispatch with session context
- [ ] Worker posts reply with real token
- [ ] Slack app configuration (event subscriptions, scopes)
- [ ] Loop guard (Invariant #11): track repeated identical messages
- [ ] Tests: event handling, session lifecycle, unauthorized rejection
- [ ] Verify: DM the bot, receive contextual response referencing today's briefing

### Wave 5: Polish + Production (Week 5-6)

**Goal**: Production-ready with migration, audit integrity, and Zero Trust.

- [ ] TASKS.md → D1 migration script
- [ ] Audit log hash chain (Invariant #7): SHA-256 linking
- [ ] Audit archive: rotate old entries to R2
- [ ] Zero Trust Access: protect `/api/briefing/trigger`
- [ ] Per-session rate limiting (Invariant #9)
- [ ] PII scrubbing on outbound (Invariant #10) — basic patterns (SSN, phone, email)
- [ ] Error handling: graceful degradation when services are down
- [ ] Monitoring: Worker analytics, D1 query performance
- [ ] `setup-secrets.sh` finalization
- [ ] Production deploy: `wrangler deploy`
- [ ] Verify: full daily cycle in production (cron → briefing → interactive follow-up)

---

## 14. Design Decisions

### Decided

| Decision | Choice | Rationale |
|----------|--------|-----------|
| **Obsidian notes** | Skip for MVP | Vault is local macOS; R2 sync would require a local agent, defeating "full cloud" goal. Add as future bridge. |
| **Cron timezone** | Single cron at 11:30 UTC | 11:30 UTC = 7:30 AM EDT / 6:30 AM EST. During EST (winter), briefing arrives at 6:30 AM — acceptable for MVP. DST-aware adjustment is fast-follow (see Pending below). |
| **Equip 5-phase pattern** | Adopted for pipeline structure | Maps naturally to Worker (orchestrator) + Sandbox (agent) boundary. Not a rigid framework — phases are just logical stages. |
| **Slack writes** | Worker-only | Sandbox reads via proxy, Worker writes with real token. Enforces Invariant #1 (agent never sees real Slack token). |
| **Job pipeline data** | Skip for MVP | `<external-project>` DB is local SQLite; porting requires its own project. Briefing omits Job Pipeline section. |
| **Memory/people files** | Skip for MVP | Local filesystem context. Agent will lack people/company context — acceptable for MVP. |
| **Newsletter sources** | Skip for MVP | `newsletter_sources.json` is local. Gmail newsletter section uses label query only; no fallback query. |

### Pending (Resolve in Wave 1)

| Decision | Options | Resolution Criteria |
|----------|---------|-------------------|
| **Sandbox SDK readiness** | (a) Use CF Sandbox SDK, (b) Mock Sandbox + local OpenClaw process | Test `env.SANDBOX.create()` in Wrangler dev. If API not stable, use mock for Waves 1-3. |
| **Audit storage** | (a) D1 only, (b) D1 hot + R2 cold archive, (c) R2 only | D1 for hot queries (last 30 days), R2 for archive. Decide retention policy during Wave 5. |
| **Cron DST adjustment** | (a) Two crons (EST/EDT) with KV flag, (b) Single cron + accept time drift, (c) Worker checks timezone at runtime | Single cron for MVP. Revisit if time drift is annoying. |

---

## Appendix A: Existing Prompt Analysis

### comprehensive_update.md (265 lines, 10 steps)

The prompt orchestrates a 10-step data collection and analysis pipeline:

1. **Steps 0-2 (JIRA)**: Discover Atlassian instance → get project keys → JQL search. Adaptation: Egress proxy calls to Atlassian REST API. First-run vs. subsequent-run JQL logic preserved.
2. **Step 3 (Granola)**: List + get meetings (last 48h). Adaptation: Egress proxy to Granola API.
3. **Step 4 (Pre-fetched data)**: Read local JSON files. Adaptation: Worker provides from D1/Phase 1.
4. **Step 5 (TASKS.md + Memory)**: Read task file and memory files. Adaptation: Worker provides tasks from D1. Memory files skipped for MVP.
5. **Step 6 (Slack)**: Search self-DM and Productivity Hub DM (last 48h). Adaptation: Egress proxy to Slack API. Cap: 3 search calls.
6. **Step 7 (Gmail)**: Search pipeline emails + ATS catch-all. Adaptation: Egress proxy to Gmail API. Cap: 5 search + 10 read.
7. **Step 8 (Calendar)**: List events (next 7 days). Adaptation: Egress proxy to Calendar API.
8. **Step 9 (Analysis)**: Cross-reference all data, find gaps, produce task mutations. No adaptation needed — agent reasoning stays in Sandbox.
9. **Step 10 (Output)**: Structured JSON. Validated by Zod schema (Section 11).

### daily_briefing.md (126 lines, 7 steps)

The prompt reads pre-fetched data and produces a formatted Slack message:

1. **Step 1 (Calendar)**: Today's events. Adaptation: Egress proxy to Calendar API.
2. **Step 2 (Tasks)**: Read TASKS.md Active section. Adaptation: Worker provides from D1.
3. **Step 3 (HN News)**: Read ai_news.json. Adaptation: Worker provides from Phase 1 pre-fetch.
4. **Step 4 (Newsletters)**: Gmail search for newsletters. Adaptation: Egress proxy to Gmail API.
5. **Step 5 (Job Pipeline)**: Read external data. Skipped for MVP.
6. **Step 6 (Comprehensive Update)**: Read comprehensive_update.json. Adaptation: Worker provides Phase 2 output.
7. **Step 7 (Format)**: Produce Slack mrkdwn. No adaptation needed.

### validate_update_schema.py (252 lines)

Direct port to Zod. All required keys, nested structure validation, and optional keys preserved in the Zod schema (Section 11). Key differences:
- Python `set` of required keys → Zod `.object()` with required fields
- `_validate_list_item_keys()` → Zod `.array(z.object({...}))` with required fields
- `OPTIONAL_TRIAGE_LIST_KEYS` → Zod `.optional()` modifier
- `SchemaError` → Zod `ZodError` (thrown by `.parse()`)

### slack_responder.py (290 lines)

Session logic and message routing ported to Worker handlers:
- `load_briefing_session()` → D1 query in `session-manager.ts`
- `should_handle_message()` → `shouldHandleMessage()` in slack-events handler
- `invoke_claude()` → Sandbox dispatch via `sandbox-router.ts`
- `ALLOWED_TOOLS` → Egress proxy budget caps (tool concept doesn't exist in proxy model)
- `SESSION_MAX_AGE_HOURS = 8` → D1 session expiry
- Socket Mode → Events API webhooks (Section 5)

---

## Appendix B: Fast-Follow Features

These are explicitly out of scope for MVP but the architecture must not prevent them.

### Claude Code Delegation (Sandbox 2)

**Pattern**: Productivity agent (Sandbox 1) writes a PRD → Worker dispatches to Claude Code agent (Sandbox 2) → headless Claude Code runs Ralph Loop to implement.

**Architectural requirements already met**:
- `SandboxConfig` supports `claude-code-agent` type
- `SandboxRouter.dispatch()` routes by type
- Egress proxy supports arbitrary service bindings (GitHub for `gh` CLI)

### Obsidian Sync

**Pattern**: Local script pushes vault metadata to R2 → Worker reads from R2 during comprehensive update.

### DST-Aware Cron

**Pattern**: Two Cron Triggers (EST and EDT) + KV flag for active timezone, or runtime timezone check.

### Full Invariant Set

Invariants 4, 5, 7, 9, 10, 11, 12 added in post-MVP waves (see Section 7 deferred table).
