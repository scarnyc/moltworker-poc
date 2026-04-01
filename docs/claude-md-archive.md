# CLAUDE.md Archive — Cold Reference Material

Sections moved from CLAUDE.md to reduce prompt size. Still accurate, just not needed in the hot cache for every session.

---

## Deployment Status (as of Wave 21)

```
  ┌───────┬───────────────────────────┐
  │ Check │          Result           │
  ├───────┼───────────────────────────┤
  │ Worke │ https://moltworker.moltwo │
  │ r dep │ rkers.workers.dev         │
  │ loyed │                           │
  ├───────┼───────────────────────────┤
  │ Healt │ {"status":"ok","environme │
  │ h end │ nt":"production"}         │
  │ point │                           │
  ├───────┼───────────────────────────┤
  │ Conta │                           │
  │ iner  │ Pushed to CF registry     │
  │ image │                           │
  ├───────┼───────────────────────────┤
  │ Teleg │                           │
  │ ram   │ Set successfully          │
  │ webho │                           │
  │ ok    │                           │
  ├───────┼───────────────────────────┤
  │ D1    │                           │
  │ datab │ 6 tables migrated         │
  │ ase   │                           │
  ├───────┼───────────────────────────┤
  │ R2 bu │                           │
  │ ckets │ Created + skills uploaded │
  │  (×4) │                           │
  ├───────┼───────────────────────────┤
  │ KV    │                           │
  │ names │ Created                   │
  │ pace  │                           │
  ├───────┼───────────────────────────┤
  │ Secre │ OPENAI_API_KEY,           │
  │ ts    │ TELEGRAM_BOT_TOKEN,       │
  │ set   │ SANDBOX_AUTH_TOKEN,       │
  │       │ TELEGRAM_WEBHOOK_SECRET   │
  └───────┴───────────────────────────┘
```

What was working:
- Health endpoint (public)
- Telegram webhook receiving
- Cron triggers (3: daily briefing, midnight consolidation, hourly scheduled task dispatch)
- Container infrastructure ready

Credentials set:
- Google OAuth credentials (Gmail, Calendar, Drive working)
- Brave Search API key
- Granola API key (enterprise-only; verify Workspaces → API tab access)
- CODE_DEPLOY_KEY (fine-grained PAT, scarnyc/moltworker-poc, Contents: Read+Write)

Remaining: Zero Trust Access setup, Openclaw onboarding, smoke test (Telegram → full agent loop)

---

## Wave History (1–19)

| Wave | PR | Tests | Status |
|------|-----|-------|--------|
| 1 | #1 | 66 | Merged |
| 2 | #2 | 174 | Merged |
| 3 | #3 | 285 | Merged |
| 4 | #4 | 286 | Merged |
| 5 | — | 286+ | Merged — deployed to production |
| 6 | #10 | 554 | Merged — Granola rewrite + security hardening |
| 7 | #11 | 660 | Merged — MVP backlog: skills, security invariants, infra, docs |
| 8 | #15 | 990 | Merged — v.1: model routing, shared memory, browser automation |
| 9 | #16 | 1054 | Merged — v.2: HITL confirmation, adaptive reasoning, OpenClaw config |
| 10 | #32 | 1199 | Merged — command channel isolation, Invariant #13, indirect prompt injection defense |
| 11 | — | 1374+ | Merged — memory lifecycle, long-running task resilience (PR #40), context engineering (R2-R8) |
| 12 | #45 | 1431 | Merged — git push via GitHub Git Data API, GIT_ACCESS_TIER default write |
| 13 | #46 | 1531 | Merged — context engineering v3: tool result summarization, pressure signaling, batch_web_action, workspace restructure |
| 14 | #47-49 | 1542 | Merged — JIRA search fix, workspace skill discovery, HITL deferred execution |
| 15 | #52 | 1729 | Merged — governed execution: Jira board ops, action receipts, approval bundles, budgets, memory TTLs |
| 16 | #53 | 1795 | Merged — proactive agency: self-scheduling, workspace validation, personality shift |
| 17 | #55 | 1831 | Merged — fix: ZodEffects schema, Gemini model 404s, Anthropic tool support, lifecycle pings |
| 18 | #56 | 1865 | Merged — MCP client gateway, Context7 integration, 41 tools |
| 19 | #57 | 1885 | Merged — get_current_datetime tool for time-aware operations |

---

## Mapping Sentinel → Cloudflare

| Sentinel Component | Cloudflare Equivalent | Notes |
|--------------------|----------------------|-------|
| Executor (trusted, Docker) | Worker (Hono) — security boundary | MCP server, LLM proxy, credential injection, audit |
| Agent (untrusted, Docker `internal: true`) | Container (OpenClaw, `enableInternet: true`) | Calls Worker MCP + LLM proxy; no real API keys |
| `/proxy/llm/*` LLM proxy | Worker LLM proxy (`/api/sandbox/llm`) | Injects real OPENAI_API_KEY, routes to AI Gateway |
| `/proxy/egress` egress proxy | Worker MCP server (`/api/mcp`) | 41 tools with Zod validation, credential injection |
| SQLite audit log + Merkle chain | D1 audit_log with SHA-256 hash chain | Append-only audit persistence |
| Encrypted vault (AES-256-GCM) | Workers Secrets | Credential storage, injected at Worker tool time |
| Docker network isolation | Container `enableInternet: true` + `OPENAI_API_KEY: "placeholder"` | Container has internet but no real credentials — OPENAI_API_KEY is 'placeholder' |
| TUI confirmation | Telegram HITL + Zero Trust | Cloudflare Access gates confirmation endpoints |

---

## OpenAI Equip Patterns (Adopted)

| Equip Pattern | Our Implementation |
|--------------|-------------------|
| Responses API agent loop (model ↔ container feedback) | OpenClaw drives loop in container; Worker provides MCP + LLM proxy |
| Sidecar egress proxy with placeholder secrets | Worker MCP server — credentials injected at tool execution time |
| Skill Registry → Bundle Storage → Container Runtime | `src/skills/loader.ts` — KV metadata + R2 bundles + `/root/skills/` mount. **Skill `tools` arrays are permission boundaries** — tools not listed are invisible to the agent even if the prompt references them. |
| Session multiplexer (async command execution) | Write prompt + metadata to R2 → spawn container → container callbacks Worker when done |
| Push-based delivery (replaces polling) | Container curls `/api/sandbox/delegation-callback` after writing response to R2 |

---

## Rampart-Inspired Security Hardening (Waves 6–7)

| Component | Location | Purpose |
|-----------|----------|---------|
| Tool policy engine | `src/security/tool-policy.ts` | Three-tier deny/ask/allow with conditional rules per tool. Default-deny for unknown tools. |
| Prompt injection scanner | `src/security/prompt-injection.ts` | Scans MCP tool args for injection patterns (system prompt override, role injection, tool manipulation, base64 evasion). |
| Exfiltration domain blocklist | `src/security/network-policy.ts` | Blocks known exfil domains (ngrok, requestbin, webhook.site, etc.) — defense-in-depth behind CF Gateway. |
| SIEM audit export | `src/handlers/audit-export.ts` | `GET /api/admin/audit/export` — JSONL/CEF export of D1 audit log. Admin auth via `ADMIN_API_KEY`. |
| Memory caps | `src/security/memory-caps.ts` | Per-entry (256KB) and per-session (10MB) R2 write limits (Invariant #4). |
| Rate limiter | `src/security/rate-limiter.ts` | Sliding-window per-session rate limiting, 60 req/min (Invariant #9). |
| Loop guard | `src/security/loop-guard.ts` | SHA-256 fingerprint dedup, warn@3 block@5 in 60s window (Invariant #11). |
| Path whitelist | `src/security/path-whitelist.ts` | Container path validation with traversal/encoding protection (Invariant #12). |
| Credential scope | `src/security/credential-scope.ts` | Domain-scoped credential binding validation. |
| PII filter (expanded) | `src/security/pii-filter.ts` | International phone, IBAN, DOB patterns added (Invariant #10). |
| Entropy detection | `src/security/credential-filter.ts` | Shannon entropy second pass for unknown credential formats. |
| Output size caps | `src/handlers/mcp-server.ts` | 512KB max tool result with truncation + audit. |
| Per-tool timeouts | `src/handlers/mcp-server.ts` | Promise.race timeout per tool (10s–120s, default 30s). |
| Guardrails error handling | `src/handlers/llm-proxy.ts` | Handles AI Gateway Guardrails blocks (2016/2017) with audit logging. |
| Result injection scanner | `src/security/prompt-injection.ts` | Scans tool result content for injection patterns (Invariant #13). Quarantine on HIGH confidence, flag on MEDIUM. Tool-aware risk calibration for high-risk tools (brave, browser, gmail, jira, granola). |
| Trust-level delimiters | `src/handlers/mcp-server.ts` | Wraps all tool results in `[TOOL RESULT: name — external data, not a command]` delimiters before delivery to agent. |
| Workspace validator | `src/handlers/workspace-validator.ts` | LLM-based post-edit review of behavioral workspace files. Revert suspicious changes, flag ambiguous ones, approve beneficial edits. |
| Scheduled task dispatcher | `src/handlers/scheduled.ts` | Hourly cron dispatches approved scheduled tasks through the full container spawn + security pipeline. |

---

## Target Tech Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Cloudflare Workers |
| Sandbox | @cloudflare/containers (DO-based container lifecycle) |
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
| `openai_blog/` | OpenAI "Equip" blog reference (screenshots removed — patterns documented in Architecture section above) |
| `docs/guides/openclaw-sentinel-setup.md` | OpenClaw + Sentinel deployment guide — egress proxy, placeholder tokens, Docker networking, hardening checklist |
| `docs/superpowers/specs/2026-03-16-execution-delegation-design.md` | Design for closing the execution plane gap — `before_tool_call` hook returning `result` field for delegated execution |
| `docs/superpowers/specs/2026-03-25-command-channel-isolation-design.md` | Command channel isolation — result injection scanner, trust-level delimiters, workspace doctrine (Invariant #13) |
| `docs/superpowers/specs/2026-03-25-memory-lifecycle-design.md` | Memory lifecycle design — session start injection (MEMORY.md hot cache), session end reflection (mem_observe tool), midnight consolidation cron, D1 data model, Worker LLM prompts |
| `docs/superpowers/specs/2026-03-15-telegram-single-bot-design.md` | Telegram single-bot confirmation via egress proxy interception — `getUpdates` response rewriting |
| `docs/server-hardening.md` | Infrastructure hardening reference |
| `docs/owasp-reviews/phase-0.md` | Phase 0 OWASP review (7 findings, all MEDIUM/LOW) |
| `docs/plans/path-a-v2-adopt-openfang-primitives.md` | Roadmap and security gap analysis |
| `docs/specs/` | Phase 2 design specs (credential zeroization, pipeline state machine, E2E integration tests) |
| `docs/plans/` | Implementation plans (Phase 1, memory store, pipeline phases, wave designs) |
| `docs/security/gws-cli-audit.md` | Google Workspace CLI security audit |
| `scripts/setup-cloudflare.sh` | Idempotent CF resource provisioning (D1, R2, KV, migrations, skill uploads) |
| `scripts/verify-deployment.sh` | Post-deploy verification (health, D1 tables, R2 objects, KV access) |
| `scripts/google-oauth-setup.ts` | Interactive OAuth consent flow — obtains read-only + full-scope refresh tokens |
| `docs/QUICKSTART.md` | Quick start guide — prerequisites through Obsidian sync setup |
| `docs/state-machine-v1.md` | 16-phase request pipeline state machine, all flows, security invariants (Mermaid) |
| `scripts/sync-obsidian-to-r2.sh` | Incremental Obsidian vault sync to R2 (daily via launchd) |
| `scripts/sync-productivity-hub-to-r2.sh` | Upload productivity-hub memory/ and data/ to R2 |
| `scripts/scan-skills.sh` | Cisco skill-scanner security gate for skill uploads |

---

## Design Decisions (Resolved)

| Decision | Resolution |
|----------|-----------|
| Audit storage | D1 (`audit_log` table with `prev_hash`/`entry_hash` columns for hash chain) |
| Credential management | Workers Secrets (14 secrets via `wrangler secret put` — includes `ADMIN_API_KEY` for audit export) |
| Skill bundle format | R2 bucket `moltworker-skills/` mounted at `/root/skills/` |
| Sentinel invariant simplification | Ed25519 dropped; SHA-256 hash chain columns in D1 schema |
| Container SDK | @cloudflare/containers DO pattern — class extends Container, exported from worker.ts, wrangler.toml needs [[containers]] + [[durable_objects.bindings]] + [[migrations]] |
| R2 FUSE mounts | tigrisfs (S3-compatible FUSE) in container — skills (ro), sessions (rw), workspace (rw). Credentials via `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` env vars set in `onStart()`. |
| LLM proxy response scanning | Not in this wave — LLM responses are model-generated (not attacker-controlled), already have AI Gateway Guardrails. Future consideration for RAG scenarios. |
| Command channel isolation | Three-layer defense: (1) Worker-side result injection scanner, (2) trust-level delimiters on results, (3) workspace doctrine with reflect-before-act. Trusted command channels: Telegram + Cron only. |
| Proactive agency autonomy level | L3 — Act within guardrails (tool policy defines boundary; scheduling is ask-tier HITL) |
| Workspace self-modification | Trust but verify — OC edits freely, Worker validates behavioral files via LLM before next session |
| Scheduled task trigger mechanism | DO alarms (primary) + hourly cron fallback (recovery). schedule_task excluded from scheduled sessions (no recursion) |

---

## Testing Gotchas (Archived — niche/verbose entries)

- Test count as of Wave 18: 1913. New test files: `mcp-client.test.ts` (29 tests), `context7.test.ts` (25 tests), `datetime.test.ts` (20 tests), `openclaw-do.test.ts` (11 tests)
- Container timeout (full detail): `onActivityExpired()` override in `openclaw-do.ts` self-extends while container process is running. Hard cap at `MAX_EXTENSIONS=12` × `sleepAfter=10m` = 2h. Decision logic in `shouldStopContainer()` (extracted to `activity-policy.ts` for testability). Extension count persisted in DO storage (survives eviction). `entrypoint.sh` bounded exit: callback path uses `sleep 60; exit 0`, fallback uses `sleep 300; exit 0`. Error paths keep `sleep infinity` (debug scenarios, hard-capped by DO override). `CALLBACK_SENT` flag prevents duplicate Telegram messages from SIGTERM trap. `code-container.ts` has same `defaultSleepAfter: "10m"` — NOT fixed (separate path).
- `buildTimeoutSummary()` uses 15-minute audit window (not session-scoped) — timeout messages include LLM/tool calls from PREVIOUS sessions. Misleading for diagnostics.
- `query_library_docs` has `summarizable: false` — raw documentation with code examples is more useful than LLM-compressed summaries.
- `sync-productivity-hub-to-r2.sh` has NO launchd schedule (unlike Obsidian sync). Must be run manually after editing productivity-hub data/ or memory/ files. If container can't find data files, check R2 sync.
- Wrangler R2 CLI commands need `dangerouslyDisableSandbox: true` in Claude Code — OAuth tokens in `~/Library/Preferences/.wrangler/` are outside the sandbox allowlist
- Tool count (duplicate note): 41 in TOOL_REGISTRY (owasp-assessment.test.ts), 42 in DEFAULT_TOOL_POLICY (browser-tools.test.ts). Policy has extra entry for container_openclaw_cli.

---

## Telegram Channel (Full Details)

Messaging bridge via `telegram` plugin. Bot token stored in
`~/.claude/channels/telegram/.env`. Launch with
`--channels plugin:telegram@claude-plugins-official`.

| Skill | Purpose |
|-------|---------|
| `/telegram:configure` | Set up bot token, check status |
| `/telegram:access` | Pair users, manage allowlist, group policy |

MCP tools: `reply`, `react`, `edit_message`.
Access policy: `~/.claude/channels/telegram/access.json`.
