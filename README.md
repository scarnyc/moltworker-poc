# moltworker

A security-hardened OpenClaw agent runtime on Cloudflare Workers. The entrypoint Worker acts as the security boundary -- it handles authentication, credential injection, audit logging, and policy enforcement. The sandboxed container runs the agent loop with no direct internet access and no raw credentials. All egress routes through the Worker's proxy, where placeholder secrets are swapped for real credentials and SSRF/domain-allowlist checks are applied.

## Architecture

```
+-------------------------------------------------------------+
|  Cloudflare Edge                                             |
|                                                              |
|  +------------------+    +------------------------------+    |
|  |  ENTRYPOINT       |    |  AI GATEWAY                   |   |
|  |  WORKER (Hono)    |--->|  Rate limiting, logging,      |   |
|  |                   |    |  model routing, caching        |   |
|  |  Auth + routing   |    +------------------------------+    |
|  |  Session mgmt     |                                       |
|  |  Zero Trust gate  |    +------------------------------+    |
|  +--------+----------+    |  R2 BUCKETS                   |   |
|           |               |  Session state, audit logs,    |   |
|           v               |  skill bundles, workspace      |   |
|  +---------------------+  +------------------------------+    |
|  |  SANDBOX CONTAINER   |                                     |
|  |  (OpenClaw agent)    |   Container is OFFLINE by default.  |
|  |                      |   All egress through Worker proxy.  |
|  |  - Agent reasoning   |                                     |
|  |  - Tool execution    |   Placeholder secrets only --       |
|  |  - Skill runtime     |   real creds injected at proxy.     |
|  |                      |                                     |
|  |  NO raw credentials  |                                     |
|  |  NO direct internet  |                                     |
|  +----------------------+                                     |
+-------------------------------------------------------------+
```

The Worker is the trust boundary. The container calls the Worker's MCP server for tool execution and the LLM proxy for model calls. The Worker injects credentials, enforces policy, and audits every action before forwarding requests.

## Prerequisites

- Cloudflare Workers **Paid plan** (Containers, D1, R2, KV)
- Node.js 18+ and pnpm
- Wrangler CLI (`pnpm add -g wrangler`) authenticated via `wrangler login`
- API keys for: OpenAI, Atlassian (Jira), Google OAuth, Granola, Brave Search, Telegram

## Quick Start

```bash
# 1. Clone and install
git clone https://github.com/scarnyc/moltworker-poc.git
cd moltworker-poc
pnpm install

# 2. Provision Cloudflare resources (idempotent)
./scripts/setup-cloudflare.sh
# Creates D1, R2 buckets, KV namespace, runs migrations,
# uploads skill files, updates wrangler.toml with real IDs

# 3. Set all 13 secrets
wrangler secret put SANDBOX_AUTH_TOKEN
wrangler secret put OPENAI_API_KEY
wrangler secret put ATLASSIAN_API_TOKEN
wrangler secret put ATLASSIAN_EMAIL
wrangler secret put ATLASSIAN_DOMAIN
wrangler secret put GOOGLE_CLIENT_ID
wrangler secret put GOOGLE_CLIENT_SECRET
wrangler secret put GOOGLE_FULL_SCOPE_REFRESH_TOKEN
wrangler secret put GOOGLE_REFRESH_TOKEN_READONLY
wrangler secret put GRANOLA_API_KEY
wrangler secret put TELEGRAM_BOT_TOKEN
wrangler secret put BRAVE_SEARCH_KEY
wrangler secret put CODE_DEPLOY_KEY

# 4. Configure wrangler.toml [vars]
#    ENVIRONMENT       = "production"
#    TELEGRAM_CHAT_ID  = "<your chat id>"
#    AI_GATEWAY_URL    = "https://gateway.ai.cloudflare.com/v1/<account>/<gateway>"
#    WORKER_URL        = "https://moltworker.<subdomain>.workers.dev"

# 5. Deploy
pnpm deploy

# 6. Verify
./scripts/verify-deployment.sh https://moltworker.<subdomain>.workers.dev
```

## Security Model

12 invariants carried forward from the Sentinel project. Every PR must maintain all of them.

| # | Invariant | Mechanism |
|---|-----------|-----------|
| 1 | No credentials in agent-visible output | Worker filters responses before returning to container |
| 2 | All tool calls audited | D1 audit table with request/session ID logged before execution |
| 3 | Blocked tool categories enforced | Worker-side policy classifier |
| 4 | Memory size caps | Worker-enforced limits on R2/KV writes |
| 5 | No credentials in memory | Credential pattern scan before persistence |
| 6 | Policy frozen at startup | `Object.freeze()` on policy config in Worker init |
| 7 | Tamper-evident audit | SHA-256 hash chain in D1 (`prev_hash`/`entry_hash` columns) |
| 8 | SSRF blocked | Private IPs, localhost, metadata endpoints rejected at egress |
| 9 | Per-session rate limiting | AI Gateway + Worker-side per-session tracking |
| 10 | PII scrubbed from outbound | SSN, phone, email patterns redacted before container sees results |
| 11 | Loop guard | Identical tool calls tracked; warn at 3, block at 5 |
| 12 | Path whitelist | File access restricted to allowed roots in container |

## MCP Tools

14 tools exposed via the Worker's MCP server at `POST /api/mcp`. Tools marked HITL require Telegram confirmation before execution.

| Tool | Service | HITL | Description |
|------|---------|------|-------------|
| `search_jira` | Jira | No | Search Jira issues using JQL |
| `get_jira_issue` | Jira | No | Get a single Jira issue by key |
| `create_jira_issue` | Jira | Yes | Create a new Jira issue |
| `list_granola_meetings` | Granola | No | List meetings for a specific date |
| `get_granola_meeting` | Granola | No | Get a single meeting with transcript |
| `brave_search` | Brave | No | Search the web via Brave Search API |
| `send_email` | Google | Yes | Send an email via Gmail |
| `create_calendar_event` | Google | Yes | Create a Google Calendar event |
| `send_telegram_message` | Telegram | No | Send a message to the user via Telegram |
| `delegate_code_task` | Code Container | Yes | Delegate a coding task to Claude Code CLI (dual approval) |
| `list_tasks` | Tasks (D1) | No | List tasks, optionally filtered by section |
| `create_task` | Tasks (D1) | Yes | Create a new task |
| `update_task` | Tasks (D1) | Yes | Update an existing task |
| `delete_task` | Tasks (D1) | Yes | Delete a task by ID |

## Configuration

### Secrets (13) -- set via `wrangler secret put`

| Secret | Description |
|--------|-------------|
| `SANDBOX_AUTH_TOKEN` | Shared token for container-to-Worker auth |
| `OPENAI_API_KEY` | OpenAI API key for LLM proxy |
| `ATLASSIAN_API_TOKEN` | Atlassian/Jira API token |
| `ATLASSIAN_EMAIL` | Atlassian account email |
| `ATLASSIAN_DOMAIN` | Atlassian domain (e.g., `myorg.atlassian.net`) |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret |
| `GOOGLE_FULL_SCOPE_REFRESH_TOKEN` | Google refresh token (full write scope) |
| `GOOGLE_REFRESH_TOKEN_READONLY` | Google refresh token (read-only scope) |
| `GRANOLA_API_KEY` | Granola API key |
| `TELEGRAM_BOT_TOKEN` | Telegram bot token |
| `BRAVE_SEARCH_KEY` | Brave Search API key |
| `CODE_DEPLOY_KEY` | SSH deploy key for git push from Code Container |

### Vars (4) -- set in `wrangler.toml [vars]`

| Var | Description |
|-----|-------------|
| `ENVIRONMENT` | `development` or `production` |
| `TELEGRAM_CHAT_ID` | Telegram chat ID for notifications and HITL confirmations |
| `AI_GATEWAY_URL` | Cloudflare AI Gateway endpoint URL |
| `WORKER_URL` | Public URL of the deployed Worker |

### Bindings

| Binding | Type | Resource |
|---------|------|----------|
| `DB` | D1 | `moltworker-db` -- audit log, tasks, hash chain |
| `KV` | KV | Config and session metadata |
| `R2` | R2 | `moltworker-storage` -- general object storage |
| `R2_SKILLS` | R2 | `moltworker-skills` -- skill bundles |
| `R2_SESSIONS` | R2 | `moltworker-sessions` -- session state |
| `R2_WORKSPACE` | R2 | `moltworker-workspace` -- Code Container task workspace |
| `CONTAINERS` | Containers | `OpenClawContainer` -- sandbox container binding |

## Development

```bash
pnpm dev          # wrangler dev (local)
pnpm test         # vitest (285 tests, @cloudflare/vitest-pool-workers)
pnpm typecheck    # tsc --noEmit
pnpm lint         # biome check .
pnpm format       # biome format --write .
```

### Project Structure

```
src/
  worker.ts                 # Hono app, routes, middleware chain
  types.ts                  # Env bindings, policy types
  errors.ts                 # Typed error classes
  agui/                     # AG-UI SSE event types
  container/                # OpenClaw Container config
  containers/               # Code Container config
  handlers/
    health.ts               # Health check endpoint
    llm-proxy.ts            # LLM proxy (Worker -> AI Gateway)
    mcp-server.ts           # MCP protocol handler
    scheduled.ts            # Cron-triggered daily briefing
    telegram-webhook.ts     # Telegram bot webhook
    telegram-delegation.ts  # HITL confirmation via Telegram
    code-delegation.ts      # Code Container task delegation
    google-auth.ts          # Google OAuth token refresh
    agui-events.ts          # AG-UI SSE event stream
  middleware/
    audit.ts                # Audit logging middleware
    jwt-validation.ts       # Zero Trust JWT validation
    policy-freeze.ts        # Freeze policy config at startup
    request-id.ts           # Request ID injection
  schemas/                  # Zod schemas for validation
  security/
    credential-filter.ts    # Strip credential patterns from output
    credential-patterns.ts  # Single source of truth for cred regexes
    network-policy.ts       # Domain allowlist, egress policy
    sandbox-auth.ts         # Container-to-Worker auth
    ssrf-guard.ts           # SSRF protection (private IP blocking)
    confirmation-gate.ts    # HITL confirmation gate
  services/
    audit-logger.ts         # D1 audit logger with hash chain
    google-oauth.ts         # Google OAuth token refresh
    task-manager.ts         # D1-backed task CRUD
  tools/                    # MCP tool implementations (see table above)
```

## Scheduled Briefing

A cron trigger runs daily at **11:30 UTC** (`30 11 * * *`). The pipeline:

1. Refreshes a read-only Google OAuth token
2. Spawns the OpenClaw Container with the `comprehensive-update` skill
3. Polls R2 for the container's output
4. Strips credential patterns from the result (invariant #1)
5. Sends the briefing to Telegram

Manual trigger:

```bash
curl -X POST https://moltworker.<subdomain>.workers.dev/cdn-cgi/handler/scheduled
```

## Routes

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/health` | Zero Trust JWT | Health check |
| POST | `/api/mcp` | Sandbox token | MCP protocol (tools/list, tools/call) |
| POST | `/api/sandbox/llm/*` | Sandbox token | LLM proxy to AI Gateway |
| POST | `/api/sandbox/google-auth` | Sandbox token | Google OAuth token refresh |
| POST | `/api/telegram/webhook` | Telegram signature | Telegram bot webhook |
| POST | `/api/agui/events` | Sandbox token | AG-UI SSE event stream |

## License

Private. Not open source.
