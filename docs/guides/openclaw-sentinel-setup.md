# OpenClaw + Sentinel Integration Guide

Deploy OpenClaw agents with Sentinel's security runtime. The gateway container runs OFFLINE (no direct internet) — all external communication flows through the executor's proxy endpoints.

## Architecture

```
┌──────────────────────────────────┐
│  openclaw-gateway container       │
│  (sentinel-internal ONLY)         │
│  OFFLINE — no direct internet     │
│                                   │
│  OpenClaw + Sentinel plugin       │
│  Sees: SENTINEL_PLACEHOLDER_*     │
│  Never sees: real credentials     │
│                                   │
│  ALL egress → executor proxy      │
└──────────────┬───────────────────┘
               │ internal network
               ▼
┌──────────────────────────────────┐
│  executor (sentinel-int + ext)    │
│  :3141 — trusted sidecar          │
│                                   │
│  /confirm-only  → classify + TUI │
│  /proxy/llm/*   → LLM APIs      │
│  /proxy/egress   → external APIs │
│                                   │
│  Domain allowlist enforcement     │
│  Placeholder → credential inject  │
│  SSRF + credential + PII filter   │
│  Merkle audit + Ed25519 signing   │
└──────────────────────────────────┘
```

The gateway container sits on `sentinel-internal` network only — no route to the internet. OpenClaw agents interact with Sentinel through the `@sentinel/openclaw-plugin` package, which calls the executor for classification (`/confirm-only`), output filtering (`/filter-output`), and LLM routing (`/proxy/llm/*`). External API calls (e.g., Telegram, GitHub) go through `/proxy/egress`.

## Quick Start

```bash
# 1. Install and build
git clone <this-repo> && cd secure-openclaw
pnpm install
pnpm build

# 2. Initialize Sentinel (interactive TUI — run in your terminal)
sentinel init          # Set master password, store API keys in vault

# 3. Set up OpenClaw integration
sentinel setup openclaw   # Copies plugin dist files, generates config

# 4. Start everything
sentinel start         # Builds Docker, starts executor + openclaw-gateway, waits for healthy
```

### Prerequisites

- Node.js 18+, pnpm 9+
- Docker Desktop
- Rust toolchain (for `crypto-native`)
- OpenClaw CLI: `npm install -g openclaw@latest`

## Egress Proxy and Credential Placeholders

The gateway container has no internet access. All outbound requests must go through the executor's `/proxy/egress` endpoint.

### How Placeholder Tokens Work

Instead of real credentials, OpenClaw agents see placeholder tokens:

```
SENTINEL_PLACEHOLDER_TELEGRAM_TOKEN
SENTINEL_PLACEHOLDER_GITHUB_TOKEN
SENTINEL_PLACEHOLDER_OPENAI_KEY
```

When the agent makes a request through `/proxy/egress`, the executor:

1. Validates the destination URL against the domain allowlist
2. Looks up the placeholder's service binding in the vault
3. Verifies the destination domain matches the credential's bound domain
4. Replaces the placeholder with the real credential
5. Applies SSRF protection, credential filtering, and PII scrubbing
6. Forwards the request and returns the filtered response

### Domain-Scoped Credential Binding

Each credential in the vault is bound to a specific service and domain. The executor enforces this binding:

| Placeholder | Service | Bound Domain |
|-------------|---------|--------------|
| `SENTINEL_PLACEHOLDER_TELEGRAM_TOKEN` | telegram | `api.telegram.org` |
| `SENTINEL_PLACEHOLDER_GITHUB_TOKEN` | github | `api.github.com` |

Cross-service injection is rejected — `SENTINEL_PLACEHOLDER_GITHUB_TOKEN` in a request to `api.telegram.org` returns an error, even if the "github" service exists in the vault.

### Example: Telegram Bot via Egress Proxy

```typescript
// Inside OpenClaw agent code — uses placeholder, not real token
const response = await fetch("http://executor:3141/proxy/egress", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    url: "https://api.telegram.org/botSENTINEL_PLACEHOLDER_TELEGRAM_TOKEN/sendMessage",
    method: "POST",
    body: { chat_id: "123", text: "Hello from OpenClaw" },
  }),
});
// Executor replaces placeholder with real bot token, forwards to Telegram
```

## API Reference

### POST /confirm-only

Classification + optional TUI confirmation without execution. Returns the classification result and confirmation status.

```json
// Request
{
  "tool": "send_email",
  "args": { "to": "user@example.com", "subject": "Report" },
  "agentId": "openclaw-agent-1"
}

// Response
{
  "classification": "write-irreversible",
  "action": "confirm",
  "confirmed": true
}
```

Use this when OpenClaw handles execution itself but wants Sentinel's policy classification and user confirmation.

### POST /classify

Classification-only (no confirmation, no execution). Returns the policy decision.

### POST /filter-output

Credential and PII scrubbing on tool output before it reaches the agent.

### POST /proxy/llm/*

LLM API proxy. Injects API keys from vault, restricts to allowlisted hosts.

### POST /proxy/egress

External API proxy. Replaces credential placeholders, enforces domain binding, applies SSRF protection.

## Plugin Installation

The `@sentinel/openclaw-plugin` package bridges OpenClaw and Sentinel.

```bash
# sentinel setup openclaw copies dist files to the OpenClaw plugin directory
sentinel setup openclaw
```

This command:
- Copies the compiled plugin dist files into OpenClaw's plugin directory
- Generates the OpenClaw config with Sentinel provider routing
- Sets up placeholder token mappings

For manual installation, see the `packages/openclaw-plugin/` package.

## Docker Networking

The gateway container runs on `sentinel-internal` network only:

```yaml
# docker-compose.yml (simplified)
services:
  openclaw-gateway:
    networks:
      - sentinel-internal    # internal: true — no internet
    environment:
      - SENTINEL_EXECUTOR_URL=http://executor:3141

  executor:
    networks:
      - sentinel-internal    # receives requests from gateway
      - sentinel-external    # reaches LLM APIs + external services
    ports:
      - "3141:3141"          # host access for TUI confirmation

networks:
  sentinel-internal:
    internal: true           # no internet access
  sentinel-external:
    internal: false          # internet access for executor only
```

## Hardening Checklist

- [ ] Gateway container is `internal: true` (no direct internet)
- [ ] All LLM calls route through `/proxy/llm/*`
- [ ] All external API calls route through `/proxy/egress`
- [ ] Credential placeholders used instead of real tokens
- [ ] Domain-scoped bindings configured for each service
- [ ] `gwsDefaultDeny: true` in Docker mode
- [ ] `SENTINEL_MODERATION_MODE=enforce` in production
- [ ] Vault password not stored in environment (prompted by `sentinel start`)
- [ ] Audit logging enabled with Ed25519 signing
