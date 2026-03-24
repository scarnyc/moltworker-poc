# Moltworker Quick Start Guide

Deploy a security-hardened OpenClaw agent runtime on Cloudflare.

## Prerequisites

- Node.js 18+
- pnpm (`npm install -g pnpm`)
- Wrangler CLI (`npm install -g wrangler`)
- Cloudflare account (free tier works)
- Telegram bot (via @BotFather)
- OpenAI API key
- Python 3.10+ (optional, for skill scanner)

## 1. Clone & Install

```bash
git clone https://github.com/scarnyc/moltworker-poc.git
cd moltworker-poc
pnpm install
```

## 2. Authenticate Wrangler

```bash
wrangler login
wrangler whoami  # Verify
```

## 3. Provision Cloudflare Resources

```bash
scripts/setup-cloudflare.sh
```

This creates:
- **D1 database:** `moltworker-db` (audit log, confirmations)
- **R2 buckets:** `moltworker-storage`, `moltworker-skills`, `moltworker-sessions`, `moltworker-workspace`
- **KV namespace:** `moltworker-kv` (skill registry, config)
- Runs D1 migrations, uploads skill files and persona files

## 4. Set Secrets

```bash
wrangler secret put OPENAI_API_KEY
wrangler secret put SANDBOX_AUTH_TOKEN
wrangler secret put TELEGRAM_BOT_TOKEN
wrangler secret put ADMIN_API_KEY

# Google OAuth (run scripts/google-oauth-setup.ts first)
wrangler secret put GOOGLE_CLIENT_ID
wrangler secret put GOOGLE_CLIENT_SECRET
wrangler secret put GOOGLE_FULL_SCOPE_REFRESH_TOKEN
wrangler secret put GOOGLE_REFRESH_TOKEN_READONLY

# Atlassian / Jira
wrangler secret put ATLASSIAN_API_TOKEN
wrangler secret put ATLASSIAN_EMAIL
wrangler secret put ATLASSIAN_DOMAIN

# Optional
wrangler secret put GRANOLA_API_KEY
wrangler secret put BRAVE_SEARCH_KEY
wrangler secret put CODE_DEPLOY_KEY
```

## 5. Configure Environment Variables

Update `wrangler.toml` `[vars]` section:

```toml
TELEGRAM_CHAT_ID  = "<your-telegram-chat-id>"
AI_GATEWAY_URL    = "https://gateway.ai.cloudflare.com/v1/<account-id>/moltworker"
WORKER_URL        = "https://moltworker.<subdomain>.workers.dev"
ENVIRONMENT       = "production"
```

## 6. Upload Workspace Files

Workspace files define the agent's identity and behavior:

```bash
# Already done by setup-cloudflare.sh, but for manual upload:
npx wrangler r2 object put moltworker-workspace/workspace/SOUL.md --file workspace/SOUL.md
npx wrangler r2 object put moltworker-workspace/workspace/USER.md --file workspace/USER.md
npx wrangler r2 object put moltworker-workspace/workspace/AGENTS.md --file workspace/AGENTS.md
npx wrangler r2 object put moltworker-workspace/workspace/TOOLS.md --file workspace/TOOLS.md
npx wrangler r2 object put moltworker-workspace/workspace/IDENTITY.md --file workspace/IDENTITY.md
```

## 7. Deploy

```bash
npx wrangler deploy
```

## 8. Set Telegram Webhook

```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://moltworker.<subdomain>.workers.dev/api/telegram/webhook"
```

## 9. Verify Deployment

```bash
scripts/verify-deployment.sh

# Or manually:
curl https://moltworker.<subdomain>.workers.dev/api/health
# -> {"status":"ok","environment":"production"}
```

## 10. Test

Send `/briefing` to your Telegram bot to trigger the daily briefing skill.

## 11. Obsidian Sync (Optional)

Sync your Obsidian vault to R2 for agent access:

```bash
# Manual run
scripts/sync-obsidian-to-r2.sh

# Install daily cron (7:00 AM EST / 12:00 UTC)
cp scripts/launchd/com.moltworker.obsidian-sync.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.moltworker.obsidian-sync.plist
```

## Architecture Overview

```
+-----------------------------------------------------------+
|                    Cloudflare Edge                         |
|                                                           |
|  +----------------+    +-------------------------------+  |
|  |  AI Gateway    |    |         Worker (Hono)          |  |
|  |  rate limit    |<---|  - MCP server (/api/mcp)       |  |
|  |  guardrails    |    |  - LLM proxy (/api/sandbox/)   |  |
|  |  DLP           |    |  - Credential injection        |  |
|  |  caching       |    |  - Audit (D1 hash chain)       |  |
|  +----------------+    |  - Tool policy engine          |  |
|                        +---------------+----------------+  |
|                                        |                   |
|                        +---------------v----------------+  |
|                        |    Container (OpenClaw)         |  |
|                        |  - Agent loop                   |  |
|                        |  - R2 FUSE mounts               |  |
|                        |  - No real API keys             |  |
|                        |  - enableInternet: true         |  |
|                        +--------------------------------+  |
|                                                           |
|  +--------+  +--------+  +--------+  +--------------+    |
|  |   D1   |  |   R2   |  |   KV   |  |   Secrets    |    |
|  | audit  |  | skills |  | config |  |  API keys    |    |
|  | chain  |  |sessions|  |registry|  |  tokens      |    |
|  +--------+  +--------+  +--------+  +--------------+    |
+-----------------------------------------------------------+
```

See [docs/state-machine-v0.md](state-machine-v0.md) for the full request pipeline.

---

## v.2 Operator Guide

### Persona Customization

The agent's identity lives in `workspace/`:

| File | Purpose |
|------|---------|
| `SOUL.md` | Core values, behavior rules, security identity |
| `USER.md` | About the user (name, role, preferences) |
| `AGENTS.md` | Workspace config, session startup, task management |
| `TOOLS.md` | Tool inventory, HITL flow docs, gotchas |
| `IDENTITY.md` | Name, emoji, theme |
| `HEARTBEAT.md` | 30-min briefing checklist |

After editing, upload to R2:
```bash
npx wrangler r2 object put moltworker-workspace/workspace/SOUL.md --file workspace/SOUL.md --remote
# Repeat for each file, or run scripts/setup-cloudflare.sh
```

### OpenClaw Configuration

`openclaw.json` configures the agent runtime:

- **Model routing:** Custom `moltworker` provider routes GPT 5.4 (primary) → Claude Opus 4.6 → Gemini 3.1 Flash Lite through the Worker's LLM proxy
- **Reasoning:** `thinkingDefault: "adaptive"` — model decides when to think. Worker translates per provider (OpenAI `reasoning.effort`, Anthropic `thinking.type: "adaptive"` + `output_config.effort`, Gemini `thinkingConfig.thinkingLevel`)
- **Heartbeat:** Every 30 min, reads `HEARTBEAT.md`, surfaces urgent items via Telegram
- **Security:** `tools.profile: "minimal"`, exec denied, elevated disabled, loop detection enabled

### HITL Confirmation Flow

Write tools (`send_email`, `create_calendar_event`, etc.) require Telegram approval:

1. **Fast path (15s):** Worker holds the MCP request, polls D1 every 2s. If you tap Approve on Telegram within 15s, the tool executes seamlessly.
2. **Slow path:** After 15s, returns `pending_confirmation` to the agent. Agent polls via `check_confirmation` tool every 10s, up to 5 minutes.
3. **Re-call bypass:** If you approved the exact same tool+args within the last 5 minutes, it executes without re-prompting.

### Heartbeat / Daily Briefings

The heartbeat runs every 30 minutes with an isolated session (low token cost). Edit `workspace/HEARTBEAT.md` to customize what gets checked:

```markdown
## Morning (before 9 AM ET)
- Check Gmail for urgent/unread from last 12h
- Check today's calendar
- Check active JIRA tasks
```

### Troubleshooting

| Issue | Fix |
|-------|-----|
| Container not starting | Check Docker is running, `npx wrangler deploy` rebuilds image |
| MCP timeout | Worker has 15s poll window; if Telegram is slow, agent falls back to `check_confirmation` |
| Confirmation expired | 5-minute TTL. Tap faster or increase TTL in `confirmation-gate.ts` |
| Missing workspace files | Run `npx wrangler r2 object put moltworker-workspace/workspace/<file> --file workspace/<file> --remote` |
| Vectorize not working | Verify index exists: `npx wrangler vectorize list` |
| Memory API 401 | Set `ADMIN_API_KEY`: `wrangler secret put ADMIN_API_KEY` |
