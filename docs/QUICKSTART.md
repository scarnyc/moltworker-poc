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

## 6. Upload Persona Files

Persona files define the agent's identity and behavior:

```bash
# Already done by setup-cloudflare.sh, but for manual upload:
npx wrangler r2 object put moltworker-workspace/SOUL.md --file persona/SOUL.md
npx wrangler r2 object put moltworker-workspace/USER.md --file persona/USER.md
npx wrangler r2 object put moltworker-workspace/AGENTS.md --file persona/AGENTS.md
npx wrangler r2 object put moltworker-workspace/TOOLS.md --file persona/TOOLS.md
npx wrangler r2 object put moltworker-workspace/IDENTITY.md --file persona/IDENTITY.md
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
