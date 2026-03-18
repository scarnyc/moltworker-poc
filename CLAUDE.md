# moltworker-poc — Secure OpenClaw on Cloudflare

Deploy a security-hardened OpenClaw agent runtime on Cloudflare using the moltworker pattern. This is a greenfield POC informed by three sources:

1. **Sentinel** — our previous secure agent runtime (Docker-based, 1100+ tests, 12 security invariants). Abandoned due to LOE but the architecture, security model, and lessons learned are gold. Source: `README.md`
2. **Cloudflare moltworker** — Entrypoint Worker + Sandbox container + AI Gateway + R2 persistence + Zero Trust Access. Source: [blog](https://blog.cloudflare.com/moltworker-self-hosted-ai-agent/) | [repo](https://github.com/cloudflare/moltworker)
3. **OpenAI Equip** — Responses API agent loop, container isolation, sidecar egress proxy with placeholder secrets, skill registry/bundle/runtime pattern. Source: `openai_blog/` screenshots

## Status: Waves 1-3 Complete — Ready to Deploy

| Wave | PR | Tests | Status |
|------|-----|-------|--------|
| 1 | #1 | 66 | Merged |
| 2 | #2 | 174 | Merged |
| 3 | #3 | 283 | Merged |

GitHub: scarnyc/moltworker-poc

### Build / Test / Lint
```bash
pnpm install          # Install dependencies
pnpm test             # Vitest (285 tests, @cloudflare/vitest-pool-workers)
pnpm typecheck        # tsc --noEmit
pnpm lint             # biome check .
pnpm format           # biome format --write .
pnpm dev              # wrangler dev (local)
pnpm deploy           # wrangler deploy (production)
```

### Testing Gotchas
- `vi.mock` does NOT work in `@cloudflare/vitest-pool-workers` — use dependency injection instead
- Hono `app.request(input, requestInit, env, executionCtx)` — env is 3rd arg, not 2nd
- Tests need `dangerouslyDisableSandbox: true` (miniflare binds TCP ports)
- `cloudflare:test` is a virtual module — exclude `test/` from tsconfig `include`

---

## Architecture

### Cloudflare Moltworker Stack

```
┌─────────────────────────────────────────────────────────────┐
│  Cloudflare Edge                                             │
│                                                              │
│  ┌──────────────────┐    ┌──────────────────────────────┐   │
│  │  ENTRYPOINT       │    │  AI GATEWAY                   │   │
│  │  WORKER (Hono)    │───▶│  Rate limiting, logging,      │   │
│  │                   │    │  model routing, caching        │   │
│  │  Auth + routing   │    └──────────────────────────────┘   │
│  │  Session mgmt     │                                       │
│  │  Zero Trust gate  │    ┌──────────────────────────────┐   │
│  └───────┬──────────┘    │  R2 BUCKET                     │   │
│          │               │  Session state, audit logs,     │   │
│          ▼               │  skill bundles                  │   │
│  ┌──────────────────┐    └──────────────────────────────┘   │
│  │  SANDBOX           │                                       │
│  │  CONTAINER          │    Sandbox is OFFLINE by default.    │
│  │  (OpenClaw agent)   │    All egress routes through the    │
│  │                     │    entrypoint worker's proxy.        │
│  │  - Agent reasoning  │                                      │
│  │  - Tool execution   │    Placeholder secrets only —        │
│  │  - Skill runtime    │    real creds injected at proxy.     │
│  │                     │                                      │
│  │  NO raw credentials │                                      │
│  │  NO direct internet │                                      │
│  └─────────────────────┘                                      │
└─────────────────────────────────────────────────────────────┘
```

### Mapping Sentinel → Cloudflare

| Sentinel Component | Cloudflare Equivalent | Notes |
|--------------------|----------------------|-------|
| Executor (trusted, Docker) | Entrypoint Worker (Hono) | Auth, classification, credential injection, audit |
| Agent (untrusted, Docker `internal: true`) | Sandbox container (offline) | No internet, no raw creds |
| `/proxy/llm/*` LLM proxy | AI Gateway | Model routing, rate limiting, prompt caching |
| `/proxy/egress` egress proxy | Worker-side egress handler | Placeholder→credential swap, domain allowlist, SSRF block |
| SQLite audit log + Merkle chain | R2 + D1 | Append-only audit persistence |
| Encrypted vault (AES-256-GCM) | Workers Secrets + Vault KV | Credential storage, injected at proxy time |
| Docker network isolation | Sandbox network policy | Container has no outbound route except through Worker |
| Ed25519 manifest signing | (evaluate need) | May simplify if CF provides tamper-evidence |
| TUI confirmation | Web confirmation UI + Zero Trust | Cloudflare Access gates the confirmation endpoint |

### OpenAI Equip Patterns to Adopt

| Equip Pattern | Our Implementation |
|--------------|-------------------|
| Responses API agent loop (model ↔ container feedback) | OpenClaw agent loop inside Sandbox |
| Sidecar egress proxy with placeholder secrets | Entrypoint Worker egress handler (same as Sentinel's `/proxy/egress`) |
| Skill Registry → Bundle Storage → Container Runtime | R2 skill bundles, Worker-side registry, Sandbox mounts at `/skills/` |
| Session multiplexer (async command execution) | Sandbox session IDs for concurrent tool calls |
| Streaming shell output (chunked model feedback) | Sandbox → Worker streaming via WebSocket or SSE |

---

## Security Invariants

Carried forward from Sentinel's 12 invariants, adapted for Cloudflare. These are **non-negotiable** — every PR must maintain them.

| # | Invariant | CF Mechanism |
|---|-----------|-------------|
| 1 | **No credentials in agent-visible output** — credential patterns stripped before results reach Sandbox | Entrypoint Worker filters responses before returning to Sandbox |
| 2 | **All tool calls audited** — every action logged with session/agent ID before execution | R2 append-only log or D1 audit table |
| 3 | **Blocked tool categories enforced** — dangerous operations denied unless allowlisted | Worker-side policy classifier (port of `packages/policy/`) |
| 4 | **Memory size caps** — agent memory capped per-entry and per-session | Worker-enforced limits on R2/KV writes |
| 5 | **No credentials in memory** — entries scanned for credential patterns before persistence | Worker-side scan before R2/KV write |
| 6 | **Policy frozen at startup** — config immutable after Worker initialization | `Object.freeze()` in Worker `fetch()` handler init |
| 7 | **Tamper-evident audit** — hash chain over audit entries | SHA-256 chain in D1/R2; evaluate Ed25519 necessity |
| 8 | **SSRF blocked** — private IPs, localhost, metadata endpoints rejected | Worker egress handler validates destinations |
| 9 | **Per-session rate limiting** — GCRA or token bucket per session | AI Gateway rate limiting + Worker-side per-session tracking |
| 10 | **PII scrubbed from outbound** — SSN, phone, email patterns redacted | Worker-side redaction before Sandbox sees results |
| 11 | **Loop guard** — identical tool calls tracked; warn at 3, block at 5 | Worker-side dedup tracker per session |
| 12 | **Path whitelist** — file access restricted to allowed roots in Sandbox | Sandbox filesystem policy |

---

## Target Tech Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Cloudflare Workers |
| Sandbox | Cloudflare Sandbox SDK (container API) |
| Framework | Hono (same as Sentinel — portable) |
| Language | TypeScript (strict mode) |
| LLM Routing | Cloudflare AI Gateway |
| Persistence | R2 (objects), D1 (structured), KV (config) |
| Auth | Cloudflare Zero Trust Access |
| Agent | OpenClaw |
| Dev/Deploy | Wrangler CLI |
| Validation | Zod (all external input) |
| Testing | Vitest |
| Lint/Format | Biome |

---

## Reference Material Map

| Location | Contents |
|----------|---------|
| `docs/sentinel_claude_md.md` | Full Sentinel architecture, 12 security invariants, 60+ gotchas, build progress (1100+ tests), project layout, conventions |
| `openai_blog/` | 13 screenshots from OpenAI "Equip" blog — tool types, Responses API agent loop, streaming output, session multiplexing, container capabilities, egress proxy with placeholder secrets, skill registry/bundle/runtime pattern, agent task orchestration phases |
| `docs/guides/openclaw-sentinel-setup.md` | OpenClaw + Sentinel deployment guide — egress proxy, placeholder tokens, Docker networking, hardening checklist |
| `docs/superpowers/specs/2026-03-16-execution-delegation-design.md` | Design for closing the execution plane gap — `before_tool_call` hook returning `result` field for delegated execution |
| `docs/superpowers/specs/2026-03-15-telegram-single-bot-design.md` | Telegram single-bot confirmation via egress proxy interception — `getUpdates` response rewriting |
| `docs/server-hardening.md` | Infrastructure hardening reference |
| `docs/owasp-reviews/phase-0.md` | Phase 0 OWASP review (7 findings, all MEDIUM/LOW) |
| `docs/plans/path-a-v2-adopt-openfang-primitives.md` | Roadmap and security gap analysis |
| `docs/specs/` | Phase 2 design specs (credential zeroization, pipeline state machine, E2E integration tests) |
| `docs/plans/` | Implementation plans (Phase 1, memory store, pipeline phases, wave designs) |
| `docs/security/gws-cli-audit.md` | Google Workspace CLI security audit |

---

## Key Design Decisions (Pending)

These need resolution during implementation:

3. **Audit storage** — R2 (append-only objects) vs D1 (SQL queries) vs hybrid
4. **Credential management** — Workers Secrets for API keys, or a KV-based vault with encryption
6. **Skill bundle format** — R2 storage + Sandbox mount path conventions
7. **Which Sentinel invariants simplify on CF** — e.g., Ed25519 signing may be unnecessary if R2 provides immutability guarantees

---

## Conventions

### TypeScript
- Strict mode, target ES2022, module ESNext
- Zod for all external input validation
- Hono for HTTP routing (portable between Node/CF Workers)
- Biome for linting and formatting (not ESLint/Prettier)
- Never include credential values in error messages

### Security
- Credential patterns: single source of truth (port from Sentinel's `credential-patterns.ts`)
- Placeholder token pattern: `MOLTWORKER_PLACEHOLDER_<SERVICE>_<KEY>` (analogous to Sentinel's `SENTINEL_PLACEHOLDER_*`)
- All egress from Sandbox through Worker proxy — no direct internet
- Domain-scoped credential binding (credential X only valid for domain Y)
- SSRF protection on all outbound requests

### Git
- Branch: `feature/MW-<number>-<description>`, `bugfix/MW-<number>-<description>`
- Semantic commits: `feat:`, `fix:`, `test:`, `refactor:`, `docs:`, `chore:`
- Pre-commit: lint + typecheck + test (once code exists)

---

## Automations

### Hooks (`.claude/settings.json`)

| Hook | Trigger | What It Does |
|------|---------|-------------|
| **Block secrets edits** | PreToolUse `Edit\|Write` | Blocks edits to `.dev.vars`, `.env`, `.env.*` — use `wrangler secret put` instead |
| **Auto-format TS** | PostToolUse `Edit\|Write` | Runs `biome format --write` on `.ts`/`.tsx` files after every edit |

### Subagents (`.claude/agents/`)

| Agent | Purpose |
|-------|---------|
| `security-reviewer` | Reviews code against all 12 security invariants + OWASP patterns. Read-only (Glob, Grep, Read, Bash). Outputs invariant status table + severity-rated findings. Run before every PR. |

### Permissions (`.claude/settings.json`)

Pre-approved commands (no confirmation prompt):
- `wrangler dev|deploy|d1|kv|r2|secret` — Cloudflare CLI operations
- `pnpm test|vitest|lint|typecheck|format:check|biome` — quality gates
- `npx @biomejs/biome` — formatter (used by PostToolUse hook)

### MCP Servers

| Server | Purpose |
|--------|---------|
| **context7** | Live documentation for Hono, Wrangler, CF Workers SDK, Zod — avoids stale training data |
| **Cloudflare Developer Platform** | Direct D1 queries, R2 bucket management, KV operations, Worker inspection from Claude |

### Backlog

See `docs/BACKLOG.md` for full backlog.
