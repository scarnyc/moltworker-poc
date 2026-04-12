# Changelog

*Project timeline: March 15 -- April 11, 2026 | 28 development waves | 73 pull requests merged | 66 to 2300+ tests*

moltworker-poc was a security-hardened AI agent runtime on Cloudflare Workers. It ran [OpenClaw](https://openclaw.dev) inside Cloudflare Containers, with the Worker acting as a security boundary -- enforcing 13 security invariants, proxying LLM calls through AI Gateway, and exposing tools via an MCP server. The agent communicated with users through Telegram and managed work via an interactive Kanban board.

This changelog tells the story of how the project evolved sprint by sprint over four weeks.

---

## Foundation -- March 15-18

### Wave 1: Security Primitives ([#1](https://github.com/scarnyc/moltworker-poc/pull/1))
- Built the security foundation: credential filtering, PII scrubbing, SSRF protection, audit logging with SHA-256 hash chain
- Established D1 schema for audit trails, session tracking, and tool call records
- Implemented Hono middleware stack with security headers, body size limits, and request validation
- Ported Sentinel's 12 security invariants to Cloudflare primitives (later extended to 13)

### Wave 2: Agent Loop & MCP Server ([#2](https://github.com/scarnyc/moltworker-poc/pull/2))
- Implemented the Worker-side agent loop, MCP tool server, and LLM proxy through AI Gateway
- Built the three-tier tool policy engine (deny/ask/allow) with conditional rules
- Added human-in-the-loop (HITL) confirmation flow for dangerous operations via Telegram
- Integrated multi-provider LLM routing with OpenAI as primary, Anthropic and Google as fallbacks

### Wave 3: Full Pipeline ([#3](https://github.com/scarnyc/moltworker-poc/pull/3))
- Wired the complete request pipeline: Telegram webhook to agent loop to tool execution to response delivery
- Built task CRUD operations backed by D1
- Added code delegation framework for container-executed tasks
- **Tests: ~66 to ~285**

---

## Agent Integration -- March 18-22

### Waves 4-6: OpenClaw Container Bootstrap ([#4](https://github.com/scarnyc/moltworker-poc/pull/4), [#5](https://github.com/scarnyc/moltworker-poc/pull/5), [#6](https://github.com/scarnyc/moltworker-poc/pull/6))
- Deployed OpenClaw inside a Cloudflare Container with R2 FUSE workspace mounts
- Briefly experimented with a Worker-driven agent loop (Equip architecture, [#5](https://github.com/scarnyc/moltworker-poc/pull/5)) before reverting to OpenClaw as the agent driver ([#6](https://github.com/scarnyc/moltworker-poc/pull/6)) -- OpenClaw's native loop was more capable than a hand-rolled alternative
- Created Dockerfile, deploy scripts, and wrangler.toml container bindings

### Wave 7: Rampart Security Hardening ([#7](https://github.com/scarnyc/moltworker-poc/pull/7))
- Ported Rampart-inspired security patterns: tool policy engine, prompt injection detection (12 patterns), audit export endpoints
- Added network policy with domain-scoped credential binding and exfiltration blocklist
- Built memory size caps and credential-in-memory scanning (Invariants #4, #5)

### Waves 8-10: Productivity Tool Suite ([#8](https://github.com/scarnyc/moltworker-poc/pull/8), [#9](https://github.com/scarnyc/moltworker-poc/pull/9), [#10](https://github.com/scarnyc/moltworker-poc/pull/10))
- Integrated Google Calendar with OAuth token refresh and shared calendar support
- Added Google Keep MCP tools (later removed -- API requires Workspace service account)
- Built Granola meeting intelligence tools with real DCR client integration
- Configured agent persona via R2 workspace files (SOUL.md, USER.md, behavioral prompts)

### Wave 11: Adversarial Audit ([#12](https://github.com/scarnyc/moltworker-poc/pull/12))
- Fixed 15 vulnerabilities discovered through adversarial security testing
- Hardened credential filtering, tightened path whitelist enforcement, plugged SSRF edge cases
- Added Zod `.regex()` guards on all URL path segment IDs to prevent path traversal

### Wave 12: Multi-Provider Routing ([#15](https://github.com/scarnyc/moltworker-poc/pull/15))
- Built transformer layer for Anthropic and Google model APIs, normalizing everything to OpenAI format
- Implemented shared memory backed by D1 (full-text search) and Vectorize (semantic search via Workers AI embeddings)
- Added browser automation tools proxied through the Worker (audited, URL-validated)

### Wave 13: HITL & Reasoning ([#16](https://github.com/scarnyc/moltworker-poc/pull/16))
- Implemented HITL confirmation gate with Telegram approval buttons and deferred execution
- Added reasoning/thinking support for models that expose chain-of-thought
- Finalized OpenClaw container config (`openclaw.json`) with MCP server integration
- **Tests: ~285 to ~600**

---

## Productivity Tools -- March 22-25

### Wave 14: Container MCP Integration ([#17](https://github.com/scarnyc/moltworker-poc/pull/17), [#18](https://github.com/scarnyc/moltworker-poc/pull/18))
- Connected OpenClaw's agent loop to the Worker MCP server -- the container could now call all 50 registered tools
- Fixed an LLM proxy hang caused by the Responses API format mismatch

### Waves 14a-14e: Reliability Sprint ([#19](https://github.com/scarnyc/moltworker-poc/pull/19), [#21](https://github.com/scarnyc/moltworker-poc/pull/21), [#22](https://github.com/scarnyc/moltworker-poc/pull/22), [#23](https://github.com/scarnyc/moltworker-poc/pull/23), [#24](https://github.com/scarnyc/moltworker-poc/pull/24), [#25](https://github.com/scarnyc/moltworker-poc/pull/25))
- Diagnosed and fixed Telegram response delivery silence -- added observability and FUSE write bypass
- Replaced `waitUntil()` polling with push-based container callbacks (CF Workers `waitUntil` has ~30s lifetime on fetch handlers)
- Passed `WORKER_URL` to container to unblock delegation callbacks
- Re-enabled OpenClaw native filesystem tools and pinned to v2026.3.22
- Added `workspace_ls` MCP tool for container workspace inspection

### Waves 14f-14i: UX & Integration Polish ([#26](https://github.com/scarnyc/moltworker-poc/pull/26), [#27](https://github.com/scarnyc/moltworker-poc/pull/27), [#28](https://github.com/scarnyc/moltworker-poc/pull/28), [#29](https://github.com/scarnyc/moltworker-poc/pull/29))
- Added Telegram typing indicator for instant UX feedback during agent processing
- Fixed Jira response parsing and migrated to `/search/jql` endpoint (old endpoint returned 410 Gone)
- Integrated shared Google Calendar support with proper OAuth scope handling
- **Tests: ~600 to ~1,000**

---

## Security & Session Hardening -- March 25-30

### Wave 15: Security Tightening ([#31](https://github.com/scarnyc/moltworker-poc/pull/31), [#32](https://github.com/scarnyc/moltworker-poc/pull/32), [#33](https://github.com/scarnyc/moltworker-poc/pull/33), [#34](https://github.com/scarnyc/moltworker-poc/pull/34), [#35](https://github.com/scarnyc/moltworker-poc/pull/35))
- Removed Google Keep (API requires Workspace service account), fixed Calendar shared support, fixed Granola stale token caching
- Implemented Invariant #13: command channel isolation and indirect prompt injection defense -- tool results scanned for injection patterns before reaching the agent
- Built OpenClaw memory lifecycle infrastructure (Phase 1)
- Added Telegram bot access control with passphrase gate
- Enforced consistent browser tool policy across all tool categories

### Wave 16: Session & Git ([#36](https://github.com/scarnyc/moltworker-poc/pull/36), [#38](https://github.com/scarnyc/moltworker-poc/pull/38), [#39](https://github.com/scarnyc/moltworker-poc/pull/39), [#40](https://github.com/scarnyc/moltworker-poc/pull/40), [#41](https://github.com/scarnyc/moltworker-poc/pull/41))
- Built cross-container session continuity via Durable Object (`SessionDO`) with 240-minute windows
- Implemented two-layer git security: `container_git` (local, tiered read/write) + `git_push` (Worker MCP, HITL-gated via GitHub Git Data API)
- Added long-running agent task resilience with container self-extension (max 2 hours)
- Removed dead D1 task tools that had been superseded by the Kanban board

### Wave 17: Context Engineering ([#43](https://github.com/scarnyc/moltworker-poc/pull/43), [#44](https://github.com/scarnyc/moltworker-poc/pull/44), [#45](https://github.com/scarnyc/moltworker-poc/pull/45), [#46](https://github.com/scarnyc/moltworker-poc/pull/46))
- Added OAuth token refresh for Granola MCP client
- Built memory housekeeping cron with staleness detection and workspace cleanup
- Implemented `executeGitPush` via GitHub Git Data API (blob, tree, commit, ref -- non-force)
- Context engineering v3: conversation summarization, context pressure signaling, `propose_action_plan` for batch execution with per-step security pipeline

### Wave 18: Governance & Scheduling ([#47](https://github.com/scarnyc/moltworker-poc/pull/47), [#48](https://github.com/scarnyc/moltworker-poc/pull/48), [#49](https://github.com/scarnyc/moltworker-poc/pull/49), [#50](https://github.com/scarnyc/moltworker-poc/pull/50), [#51](https://github.com/scarnyc/moltworker-poc/pull/51), [#52](https://github.com/scarnyc/moltworker-poc/pull/52))
- Fixed empty Jira search results (missing `&fields=` parameter)
- Enabled OpenClaw workspace skill discovery -- the agent could create and load its own skills
- Built HITL deferred execution: when Telegram approval arrives after the 120s poll timeout, `check_confirmation` executes the tool with full security pipeline and CAS locking
- Upgraded Gemini from `2.0-flash-lite` to `3.1-flash-lite` (predecessor model sunset)
- Added governed execution with per-session write tool budgets and Jira board operations
- **Tests crossed 1,000**

### Wave 19: Proactive Agency ([#53](https://github.com/scarnyc/moltworker-poc/pull/53), [#54](https://github.com/scarnyc/moltworker-poc/pull/54))
- Built self-scheduling: the agent can schedule its own future tasks with recurring HITL re-approval
- Added workspace validation -- behavioral files (SOUL.md, USER.md) validated via LLM post-edit
- Fixed briefing session hijacking ad-hoc user messages (SessionDO 240-min window contamination)
- **Tests: ~1,200 to ~1,729**

---

## Observability & UX -- March 31 -- April 2

### Wave 20: OTel Tracing ([#55](https://github.com/scarnyc/moltworker-poc/pull/55), [#56](https://github.com/scarnyc/moltworker-poc/pull/56), [#57](https://github.com/scarnyc/moltworker-poc/pull/57), [#58](https://github.com/scarnyc/moltworker-poc/pull/58), [#59](https://github.com/scarnyc/moltworker-poc/pull/59), [#60](https://github.com/scarnyc/moltworker-poc/pull/60))
- Resolved OpenClaw silent failures (streaming normalization -- non-OpenAI providers got raw SSE that OpenClaw couldn't parse)
- Built MCP client gateway with Context7 integration for live library documentation
- Added `get_current_datetime` tool (containers have no system clock context)
- Implemented container self-extension during long-running tasks via `onActivityExpired()` override
- Deployed OpenTelemetry auto-instrumentation on the Worker + OpenClaw diagnostics-otel config
- **Tests: 1,888**

### Wave 21: Axiom Backend ([#61](https://github.com/scarnyc/moltworker-poc/pull/61), [#62](https://github.com/scarnyc/moltworker-poc/pull/62))
- Added `container_openclaw_cli` tool for HITL-gated container diagnostics (double allowlist pattern)
- Deployed Axiom as OTel backend with custom Worker spans: tool execution, LLM proxy latency, HITL flow, container lifecycle
- **Tests: 1,928**

### Wave 22: Config Hot-Reload ([#63](https://github.com/scarnyc/moltworker-poc/pull/63), [#64](https://github.com/scarnyc/moltworker-poc/pull/64))
- Built container config hot-reload from R2 -- entrypoint copies `openclaw.json` from R2 workspace at every boot, making R2 the authoritative runtime config source
- Added CLI mode detection to distinguish interactive Telegram sessions from scheduled/cron tasks
- Suppressed noisy workspace edit notifications
- **Tests: 1,982**

### Wave 23: Interactive Kanban Board ([#65](https://github.com/scarnyc/moltworker-poc/pull/65))
- Built a full interactive Kanban board served from the Worker with cookie-based auth
- MCP tools for board manipulation (create, move, update, archive tasks)
- Seed parser supporting both priority-based and time-horizon section formats
- Three-tier auth: Bearer header (MCP tools), cookie (browser), `?token=` query param (sets cookie)
- **Tests crossed 2,000 (2,057)**

---

## Expansion -- April 2-4

### Wave 24: Web Crawling ([#66](https://github.com/scarnyc/moltworker-poc/pull/66))
- Integrated Crawl4AI 0.8.6 with Browserbase CDP for headless web crawling
- Container-local `container_web_crawl` tool with HITL approval (same pattern as `container_openclaw_cli`)
- No local Chromium needed -- all browser rendering happens on Browserbase infrastructure
- **Tests: 2,087**

### Wave 25: Google Docs ([#68](https://github.com/scarnyc/moltworker-poc/pull/68))
- Built Google Docs MCP tools: read, create, append, update
- Shared read token cache via `getReadToken()` for efficient API usage
- Dual-format document ID validation (URL or bare ID) via Zod `.refine()`
- **Tests: 2,195**

### Wave 26: Control UI ([#69](https://github.com/scarnyc/moltworker-poc/pull/69), [#70](https://github.com/scarnyc/moltworker-poc/pull/70))
- Exposed OpenClaw gateway at `/control` path with `trusted-proxy` auth mode
- Active container tracking via KV for session management
- Added `/new` command and session reset for container refresh

### Wave 27: Mobile Responsive ([#71](https://github.com/scarnyc/moltworker-poc/pull/71))
- Made the Kanban board fully mobile responsive with touch-friendly card actions
- Built kebab menu, bottom sheet UI, and tab navigation for mobile viewports
- Ephemeral DOM listener pattern (`_docClickCleanup` / `_sheetEscCleanup`) to prevent memory leaks
- **Tests: 2,233**

---

## Final Sprint -- April 4-6

### Wave 28: Proactive Agency ([#72](https://github.com/scarnyc/moltworker-poc/pull/72), [#73](https://github.com/scarnyc/moltworker-poc/pull/73), [#74](https://github.com/scarnyc/moltworker-poc/pull/74), [#75](https://github.com/scarnyc/moltworker-poc/pull/75), [#77](https://github.com/scarnyc/moltworker-poc/pull/77), [#78](https://github.com/scarnyc/moltworker-poc/pull/78), [#79](https://github.com/scarnyc/moltworker-poc/pull/79))
- Added pre-session context enrichment: D1 queries for critical board tasks, scheduled tasks, and memory principles injected into every session prompt
- Built proactive alerts: Telegram notifications for stale board tasks (3+ days) and overdue scheduled tasks (2+ hours), KV rate-limited
- Implemented quick-scan cron at UTC 18:00 with KV deduplication and `proactive-mode` toggle
- Deployed CF Access as universal identity layer for Control UI and Telegram channel linking
- Reduced proactive cron from hourly to 6-hourly with `set_proactive_mode` KV toggle after tuning in production
- Routed all LLM traffic through AI Gateway (removed direct Anthropic subscription bypass)

### Final Wave: Model Swap & Security Audit ([#80](https://github.com/scarnyc/moltworker-poc/pull/80), [#82](https://github.com/scarnyc/moltworker-poc/pull/82), [#83](https://github.com/scarnyc/moltworker-poc/pull/83), [#84](https://github.com/scarnyc/moltworker-poc/pull/84))
- Swapped primary model to `gpt-5.4-mini` (OpenAI) after Gemini rejected `additionalProperties` in tool schemas
- Conducted full security audit verifying all 13 invariants, produced NIST 800-53 mapping
- Penetration tested the MCP pipeline, LLM proxy, and container boundary
- Removed Code Container (Claude Code in container) -- DO migration v4 `deleted_classes`
- Upgraded OpenClaw from v2026.3.22 to v2026.3.28 (v2026.4.2 caused container spawn failures and was rolled back)
- Added container version audit pings to `/api/sandbox/audit`
- **Tests: 2,300+**

---

## Teardown -- April 11 (MOL-134)

Permanent shutdown. The project had served its purpose as a proof of concept -- demonstrating that a security-hardened AI agent runtime could run entirely on Cloudflare's edge infrastructure with 13 enforced security invariants.

### Resources Destroyed

| Resource | Details |
|----------|---------|
| **Worker** | `moltworker` + 3 cron triggers (daily briefing, nightly consolidation, 6-hourly dispatch) |
| **D1 Database** | `moltworker-db` -- 7.2 MB (audit log, board tasks, memory, confirmations, scheduled tasks) |
| **R2 Buckets** | 5 buckets, 1,889 objects total: sessions (995), workspace (889), skills (3), audit-logs (2), storage (0) |
| **KV Namespace** | Rate limiter state, container tracking, feature toggles |
| **Vectorize Index** | `moltworker-embeddings` -- semantic memory search |
| **Container Images** | 111 images (4 Code Container + 107 OpenClaw Container) |
| **AI Gateway** | `moltworker` gateway + `openai` provider route |
| **CF Access** | Application covering `/control/*` + `/auth/channel-link` |
| **Subscription** | Cloudflare One -- downgraded |

### Vendor Keys Rotated/Revoked (10 total)

- **Rotated** (5): OpenAI, Anthropic, Google AI Studio, Atlassian API token, Granola DCR client
- **Revoked** (4): Brave Search, Browserbase API key + project, Telegram bot (deleted via @BotFather)
- **Scoped revocation** (1): Google OAuth refresh tokens revoked via myaccount.google.com/permissions (OAuth client preserved -- shared across gmail-mcp, calendar-mcp, claude, <redacted-project>)

### Recovery Artifacts

- Git tag [`teardown/mol-134`](https://github.com/scarnyc/moltworker-poc/releases/tag/teardown/mol-134) -- last known-good deployed source (commit `5189af3`)
- R2 workspace backup (643 files) at `~/Backups/moltworker-teardown-2026-04-11/workspace/`
- Full rotation audit trail at [`docs/teardown/MOL-134-rotation-log.md`](docs/teardown/MOL-134-rotation-log.md)

---

## By the Numbers

| Metric | Value |
|--------|-------|
| Development period | 28 days (March 15 -- April 11, 2026) |
| Pull requests | 73 merged |
| Test suite | 66 to 2,300+ (Vitest + @cloudflare/vitest-pool-workers) |
| MCP tools | 50 registered (Worker) + 4 container-local |
| Security invariants | 13, all verified in final audit |
| LLM providers | 3 (OpenAI, Anthropic, Google) with automatic failover |
| D1 migrations | 14 |
| Cron triggers | 3 (daily briefing, nightly consolidation, 6-hourly dispatch) |
| External integrations | Telegram, Jira, Google Calendar, Google Docs, Granola, Brave Search, Browserbase, Context7 |
