# Context Engineering v.3 — Tool Result Summarization, Pressure Signaling, Batch Execution

**Date:** 2026-03-27
**Status:** Design
**Wave:** 13 (Phase 1 of 3-phase context engineering roadmap)

---

## Problem

Complex multi-step tasks exhaust OC's 200K token context window before completion.

**Forensic evidence:** "Sign me up for newsletters" session (2026-03-26, session `tg-1234567890-1774528864600`):
- 6 container spawns over 68 minutes
- 180 tool calls total (16 brave_search, 50+ browser_evaluate, 10+ browser_navigate, etc.)
- Only the final conservative spawn (#6, 15 tools) produced a useful 4,294-char report
- Spawn #5 made 64 tool calls with NO completion — context exhaustion or timeout

**Root causes:**
1. **Tool results too large** — brave_search returns ~2-4K tokens each; 8 parallel calls = 16-32K tokens in one batch
2. **No pressure awareness** — Worker has zero visibility into OC's context utilization
3. **No batch primitive** — OC must make N individual tool calls for N repetitive operations, each adding results to context
4. **Workspace docs monolithic** — TOOLS-FULL.md (12KB) loaded as one blob when OC needs one tool's details

---

## Phase Overview

| Phase | Wave | Scope | LOE | Impact |
|-------|------|-------|-----|--------|
| **1 (this spec)** | 13 | R9 summarization + R11 pressure signaling + batch_web_action + workspace restructure | Medium | High — directly addresses all 4 root causes |
| 2 | 14 | R10 skill-scoped context profiles + tool_discover (deferred tool loading) + enhanced pruning config | Medium | Medium — reduces baseline overhead |
| 3 | 15 | R12 persistent gateway mode (multi-turn compaction) | High | Highest — architecture change |

---

## Phase 1 Design

### R9: Worker-Side Tool Result Summarization

#### Concept

For tool results exceeding 16K characters (~4K tokens), the Worker calls Gemini Flash Lite to summarize before returning to OC. Integrates into the existing MCP pipeline after credential filter + PII scrub (Gemini never sees raw credentials/PII).

#### Pipeline Integration (mcp-server.ts)

Current pipeline at lines 781-893:

```
tool.handler() → injection scan → credential_filter (L784) → pii_scrub (L787)
    → [NEW: summarize] → size_cap (L790) → JSON re-parse → trust-level delimiters → MCP format → error guard
```

The new step inserts between PII scrub and output size cap.

#### Summarizable Tools

| Tool | summarizable | Rationale |
|------|-------------|-----------|
| brave_search | yes | 2-4K tokens × 5-20 results |
| browser_navigate | yes | Aria snapshots 10-50K chars |
| browser_snapshot | yes | Same as navigate |
| browser_evaluate | yes | Arbitrary JS output, often huge |
| google_gmail_list | yes | Email lists with full snippets |
| google_gmail_read | yes | Full email bodies |
| jira_get_issue | yes | Full issue + comment history |
| workspace_read | yes | Full file contents |
| All others | no | Return small confirmations |

#### Summarization Prompt

**System prompt:**
```
You are a tool result summarizer for an AI agent. Compress tool results while preserving ALL actionable information.

PRESERVE: URLs, CSS selectors, form field names/IDs, email subjects, dates, person names, record IDs, error messages, status codes, API endpoints.
REMOVE: Verbose HTML, repeated boilerplate, advertising text, navigation menus, cookie banners, accessibility tree noise.
OUTPUT: Only the compressed content. No preamble. Maximum 4000 characters.
```

**Per-tool suffixes:**

| Tool | Suffix |
|------|--------|
| brave_search | "Keep: title + URL + 1-sentence description per result. Drop deep_results, extra_snippets, profile metadata." |
| browser_navigate/snapshot | "Keep: form inputs (name, type, placeholder), buttons (text, id), links (text, href), error messages. Drop decorative ARIA roles." |
| browser_evaluate | "Keep: return value structure, key data fields. Drop HTML fragments unless they contain form elements or error messages." |
| google_gmail_list | "Keep: subject, from, date, snippet (first line). Drop thread metadata, label IDs." |
| google_gmail_read | "Keep: subject, from, date, body text (first 500 chars), attachments list. Drop headers, MIME structure." |
| jira_get_issue | "Keep: summary, status, assignee, priority, last 2 comments. Drop change history, workflow transitions." |
| workspace_read | "Keep: first 200 lines or structured data. Drop repetitive content." |

#### LLM Call Pattern

Same pattern as `composeMEMORY()` in `src/memory/hot-cache.ts` (lines 210-274):
- Model: `gemini-2.0-flash-lite`
- URL: `${env.AI_GATEWAY_BASE}/google-ai-studio/v1beta/models/gemini-2.0-flash-lite:generateContent?key=${env.GOOGLE_AI_KEY}`
- Headers: `cf-aig-authorization: Bearer ${env.CF_AIG_TOKEN}`
- Temperature: 0.1
- maxOutputTokens: 2048

Cost: ~$0.0003/call. Even 100/day = $0.03.
Latency: ~200-500ms. Acceptable vs. 10-30s cost of context exhaustion triggering new container spawn.

#### KV Cache

- **Key:** `summary:{toolName}:{sha256(content)}`
- **Value:** `{ summary: string, originalChars: number, summaryChars: number, model: string, createdAt: string }`
- **TTL:** 3600 seconds (1 hour)
- Content-addressed — same query returning identical results hits cache. No session ID in key (nothing session-specific in the content).

#### Graceful Degradation

If Gemini call fails, return original unsummarized content. KV errors are non-fatal. Log all failures for observability.

#### New File: `src/services/tool-summarizer.ts`

Exports:
- `maybeSummarize(toolName: string, content: string, deps: SummarizerDeps): Promise<string>` — returns original content if below threshold or if tool is not summarizable
- `SUMMARIZE_THRESHOLD_CHARS = 16_000` (~4K tokens)
- `SUMMARIZE_MAX_OUTPUT_CHARS = 4_000`

#### ToolDefinition Change

Add `summarizable?: boolean` to `ToolDefinition` interface in `src/tools/registry.ts`.

---

### R11: Context Pressure Signaling

#### Concept

Extract token usage from LLM proxy responses, track cumulative session tokens in KV, inject system messages at pressure thresholds on the next LLM request.

#### Session ID Correlation

The LLM proxy currently has no session ID. The MCP server gets it from `X-Session-ID` header (mcp-server.ts:259), but OC sends LLM requests through the OpenAI SDK which doesn't add custom headers.

**Fix:** Add `"headers": { "X-Session-ID": "${SESSION_ID}" }` to the OC provider config in openclaw.json. Needs verification that OC propagates custom headers from provider config. Fallback: if OC doesn't support custom headers, the Worker can derive session from a secondary correlation (e.g., match by source IP + auth token within a time window, since each container has a unique IP).

#### Token Extraction

**Non-streaming (llm-proxy.ts, after line 256):**
After `const normalized = transformer.normalizeResponse(responseBody)`, extract `normalized.usage.prompt_tokens` and `normalized.usage.completion_tokens`.

**Streaming (llm-proxy.ts, line 320):**
Create a `TransformStream` passthrough that:
1. Forwards all chunks unchanged (zero-copy)
2. Accumulates a small tail buffer watching for `"usage":` in the final SSE chunk
3. Fires-and-forgets `trackTokenUsage()` via KV

**Key insight:** `prompt_tokens` from the latest LLM call approximates OC's current context size (OC sends full conversation history each request). Track `max(prompt_tokens)` across calls, not `sum(total_tokens)`.

#### KV Schema

- **Key:** `session:{sessionId}:context_usage`
- **Value:** `{ maxPromptTokens: number, totalCompletionTokens: number, llmCallCount: number, pressureLevel: 'normal'|'warning'|'critical', lastUpdatedAt: string }`
- **TTL:** 7200 seconds (2 hours, session lifespan)

#### Pressure Thresholds

| Level | Threshold | Trigger |
|-------|-----------|---------|
| Normal | < 140K prompt tokens (70%) | No injection |
| Warning | >= 140K (70%) | System message injected on next LLM request |
| Critical | >= 170K (85%) | Stronger system message injected |

#### Warning Message

```
[CONTEXT PRESSURE: WARNING]
You have used approximately 70% of your context window. To avoid context exhaustion:
- Reduce parallel tool calls to 2-3 maximum
- Flush important observations to memory now (mem_observe)
- Summarize progress so far before continuing
```

#### Critical Message

```
[CONTEXT PRESSURE: CRITICAL]
You have used approximately 85% of your context window. You MUST:
1. Immediately write a progress summary using mem_observe
2. Complete your current sub-task and respond to the user
3. Do NOT start new tool call sequences
4. If the task is incomplete, tell the user what remains
```

#### Injection Mechanism (llm-proxy.ts, before line 129)

Before request transformation, check KV for pressure level. If warning/critical, prepend system message to the request body's messages array (or input field for Responses API).

This is clean because:
- System messages are the natural channel for influencing LLM behavior
- Works identically for streaming and non-streaming
- No response format modification needed

#### New File: `src/services/context-pressure.ts`

Exports:
- `trackTokenUsage(sessionId: string, usage: { prompt_tokens: number, completion_tokens: number }, kv: KVNamespace): Promise<void>`
- `checkContextPressure(sessionId: string, kv: KVNamespace): Promise<string | null>` — returns pressure message or null
- `createUsageExtractorStream(sessionId: string, kv: KVNamespace): TransformStream` — for streaming responses

---

### batch_web_action: Batch Execution Tool

#### Concept

Inspired by Claude Code's "programmatic tool calling" pattern. Instead of OC making N individual tool calls for N repetitive web operations (each adding results to context), OC makes 1 batch call. The Worker executes all operations server-side and returns only a summary.

This is the programmatic tool calling pattern adapted for our Worker-as-sandbox architecture.

#### Tool Definition

```typescript
{
  name: "batch_web_action",
  description: "Execute a batch of web automation actions (search → navigate → fill form → click) in sequence. The Worker handles all intermediate steps and returns only a summary. Use for tasks repeating the same web pattern across many targets (newsletter signups, form fills, data collection). Max 20 actions per batch.",
  inputSchema: z.object({
    actions: z.array(z.object({
      search_query: z.string().describe("Brave search query to find the target page"),
      navigate_url: z.string().url().optional().describe("Direct URL if known (skips search)"),
      fill_fields: z.record(z.string()).optional().describe("Form fields to fill, e.g. { email: 'user@example.com' }"),
      click_selector: z.string().optional().describe("CSS selector for submit/action button"),
      evaluate_script: z.string().optional().describe("JS script to run on the page for custom automation"),
    })).max(20),
    default_email: z.string().email().optional().describe("Default email for form fills"),
  }),
}
```

#### Worker-Side Execution

For each action in the batch:
1. If `search_query` provided: call `brave_search` handler → extract first relevant URL
2. Call `browser_navigate` handler with target URL
3. If `fill_fields` provided: call `browser_fill` handler for each field
4. If `click_selector` provided: call `browser_click` handler
5. If `evaluate_script` provided: call `browser_evaluate` handler
6. Record result (success/failure/needs-confirmation)

Each sub-action goes through the existing security pipeline:
- Audit logging (Invariant #2)
- SSRF validation (Invariant #8) — validates all URLs
- Injection scanning (Invariant #13) — scans all inputs
- Credential filter + PII scrub on all results

#### Return Format

```json
{
  "summary": "Processed 15 of 20 actions",
  "completed": [
    { "name": "Product Compass", "url": "https://...", "status": "subscribed" },
    { "name": "AlphaSignal", "url": "https://...", "status": "subscribed" }
  ],
  "failed": [
    { "name": "Hamel's Substack", "url": "https://...", "reason": "no email input found" }
  ],
  "needs_confirmation": [
    { "name": "LangChain", "url": "https://...", "reason": "email verification required" }
  ]
}
```

Only this summary enters OC's context. Intermediate search results, page snapshots, and form interactions stay server-side.

#### Security Considerations

- **Rate limiting:** Batch tool counts as 1 MCP call for the loop guard, but individual sub-actions are rate-limited normally (60 req/min per session)
- **HITL:** `batch_web_action` itself is in the `ask` policy tier — requires Telegram confirmation before execution ("V wants to run 15 web actions, approve?")
- **Max batch size:** 20 actions per call (hardcoded in Zod schema)
- **Per-action timeout:** Each sub-action has the existing per-tool timeout (browser: 30s, search: 10s)
- **Total timeout:** 120s for the entire batch (same as delegate_code_task)

#### New File: `src/tools/batch-web-action.ts`

Exports tool definition + handler. Handler orchestrates calls to existing tool handlers (brave_search, browser_navigate, browser_fill, browser_click, browser_evaluate) — reuses existing code, no duplication.

#### Tool Count Update

Adding `batch_web_action` increases tool count from 27 to 28. Update hardcoded count in:
- `test/unit/tool-policy.test.ts`
- `test/unit/owasp-assessment.test.ts`
- `test/unit/browser-tools.test.ts`

---

### Workspace File Restructure

#### Files to Delete

- `workspace/TOOLS-FULL.md` (12KB)
- `workspace/AGENTS-FULL.md` (12KB)

#### New Directory Structure

```
workspace/
├── SOUL.md                          (unchanged)
├── USER.md                          (unchanged)
├── IDENTITY.md                      (unchanged)
├── BOOTSTRAP.md                     (UPDATE — reference new structure)
├── MEMORY.md                        (unchanged — hot cache)
├── TASKS.md                         (unchanged)
├── PROGRESS.md                      (unchanged)
├── HEARTBEAT.md                     (unchanged)
├── TOOLS.md                         (UPDATE — add batch_web_action, reference tools/ dir)
├── AGENTS.md                        (UPDATE — add context management, reference agents/ dir)
├── tools/
│   ├── search.md                    (~1.5KB — brave_search)
│   ├── browser.md                   (~2KB — browser_* tools)
│   ├── google.md                    (~2KB — gmail, calendar, drive)
│   ├── memory.md                    (~1KB — mem_*, workspace_*)
│   ├── code.md                      (~1KB — delegate_code_task, git_push)
│   ├── comms.md                     (~1KB — jira_*, granola_*)
│   └── batch.md                     (~1.5KB — batch_web_action — NEW)
└── agents/
    ├── workflows.md                 (~2KB — task execution, session startup, memory discipline)
    ├── context-management.md        (~2KB — NEW: pressure signals, batch-over-sequential, doc loading)
    └── red-lines.md                 (~1KB — security boundaries)
```

#### Key Content: TOOLS.md (updated slim index)

```markdown
# Tools Quick Reference

## Core Tools (always available)
- mem_observe, mem_search — memory read/write
- workspace_ls, workspace_read — file access
- brave_search — web search
- browser_navigate, browser_evaluate — web interaction
- google_gmail_list — email

## Batch Operations
- batch_web_action — execute repeated search→navigate→fill sequences in one call.
  USE THIS for any task repeating the same pattern across many targets.
  Returns summary only. Read tools/batch.md for details.

## Per-Category Reference
When you need full tool details, read the specific file:
- tools/search.md, tools/browser.md, tools/google.md
- tools/memory.md, tools/code.md, tools/comms.md, tools/batch.md

DO NOT read all tool files at once — only read what the current task needs.
```

#### Key Content: agents/context-management.md (new)

```markdown
# Context Management

## How Your Context Works
- 200K token context window
- Tool results are the #1 consumer (each search/browser result = 1-4K tokens)
- The Worker summarizes large results before you see them (>4K tokens compressed)
- You will receive CONTEXT PRESSURE signals when running low

## Context Pressure Signals
[CONTEXT PRESSURE: WARNING] → reduce parallel calls to 2-3, mem_observe now, summarize progress
[CONTEXT PRESSURE: CRITICAL] → mem_observe immediately, complete current task, respond, list remaining work

## Batch Over Sequential
For repetitive tasks (5+ similar operations), ALWAYS use batch_web_action
instead of individual tool calls. One batch = one result in context.
Individual calls = N results × 2-4K tokens each.

## Tool Reference Loading
Read tool docs from tools/*.md ONE CATEGORY AT A TIME.
Never load all tool reference files simultaneously.
```

#### Key Content: tools/batch.md (new)

```markdown
# batch_web_action

Execute a batch of web actions in sequence. The Worker handles all intermediate
steps (search, navigate, fill, click) and returns only a summary.
Intermediate results do NOT enter your context.

## When to Use
- Signing up for multiple newsletters/services
- Filling similar forms across many sites
- Collecting data from multiple pages
- Any task repeating the same web pattern 5+ times

## When NOT to Use
- Unique one-off web interactions
- Tasks requiring different logic per target
- When you need to inspect intermediate results to decide next steps

## Input
- actions: array (max 20) of { search_query, navigate_url?, fill_fields?, click_selector?, evaluate_script? }
- default_email: optional email for form fills

## Output
Summary: { completed: [...], failed: [...], needs_confirmation: [...] }

## Example
"Sign me up for 15 newsletters" → batch_web_action({ actions: [...15 items...], default_email: "user@example.com" })
NOT: 15× brave_search + 15× browser_navigate + 15× browser_fill (= 45+ results in context)
```

#### R2 Sync

All new/updated files uploaded to `moltworker-workspace/workspace/...` via:
```bash
scripts/sync-productivity-hub-to-r2.sh  # or manual wrangler r2 object put
```

FUSE mount makes them visible at `/root/.openclaw/workspace/`.

---

## Security Invariant Compliance

| # | Invariant | Impact |
|---|-----------|--------|
| 1 | No credentials in output | Summarization operates on already-filtered content (after credential filter) |
| 2 | All actions audited | Summarization audited as `tool_result_summarized`. Batch sub-actions individually audited. |
| 8 | SSRF blocked | batch_web_action validates all URLs via existing SSRF check |
| 9 | Rate limiting | Batch sub-actions rate-limited individually (60 req/min) |
| 10 | PII scrubbed | Summarization operates on already-scrubbed content (after PII filter) |
| 11 | Loop guard | batch_web_action counts as 1 call for loop guard; sub-actions exempt |
| 13 | Result injection scanned | Batch sub-action results scanned individually before aggregation |

Gemini Flash Lite calls go through AI Gateway (`AI_GATEWAY_BASE`), maintaining audit trail.

---

## Configuration Changes

#### openclaw.json

Add custom header for session ID correlation (R11):
```json
"moltworker": {
    "baseUrl": "${OPENAI_BASE_URL}",
    "apiKey": "${SANDBOX_AUTH_TOKEN}",
    "headers": { "X-Session-ID": "${SESSION_ID}" },
    "api": "openai-responses",
    ...
}
```

No other config changes needed — existing compaction and pruning settings remain as-is.

---

## New Files

| File | Purpose |
|------|---------|
| `src/services/tool-summarizer.ts` | Gemini Flash Lite summarization + KV cache |
| `src/services/context-pressure.ts` | Token tracking + pressure signal injection |
| `src/tools/batch-web-action.ts` | Batch execution tool definition + handler |
| `test/unit/tool-summarizer.test.ts` | ~20 tests |
| `test/unit/context-pressure.test.ts` | ~15 tests |
| `test/unit/batch-web-action.test.ts` | ~20 tests |
| `workspace/tools/*.md` (7 files) | Per-category tool reference docs |
| `workspace/agents/*.md` (3 files) | Workflow, context management, red lines docs |

## Modified Files

| File | Change |
|------|--------|
| `src/tools/registry.ts` | Add `summarizable?: boolean` to `ToolDefinition` |
| `src/handlers/mcp-server.ts` | Insert summarization step in pipeline (after L787) |
| `src/handlers/llm-proxy.ts` | Token extraction (non-streaming L256, streaming L320) + pressure injection (before L129) |
| `src/tools/register-all.ts` | Propagate `summarizable`, register `batch_web_action` |
| 8 tool source files | Set `summarizable: true` |
| `src/session/types.ts` | Add pressure threshold constants |
| `container/config/.openclaw/openclaw.json` | Add `headers` to provider config |
| `openclaw.json` (root reference) | Same headers change |
| `workspace/TOOLS.md` | Add batch_web_action, reference tools/ dir |
| `workspace/AGENTS.md` | Add context management, reference agents/ dir |
| `workspace/BOOTSTRAP.md` | Reference agents/context-management.md |
| `test/unit/tool-policy.test.ts` | Update tool count 27 → 28 |
| `test/unit/owasp-assessment.test.ts` | Update tool count 27 → 28 |
| `test/unit/browser-tools.test.ts` | Update tool count 27 → 28 |

## Files to Delete

| File | Reason |
|------|--------|
| `workspace/TOOLS-FULL.md` | Replaced by per-category tools/*.md files |
| `workspace/AGENTS-FULL.md` | Replaced by per-category agents/*.md files |

---

## Verification Plan

1. **Unit tests:** `pnpm test` — all new + existing tests pass
2. **Type check:** `pnpm typecheck` — no errors
3. **Lint:** `pnpm lint` — clean
4. **R9 verification:** Send a Telegram message triggering brave_search. Check D1 audit log for `tool_result_summarized` action. Verify KV cache hit on repeated query.
5. **R11 verification:** Send a long multi-tool Telegram message. Monitor KV `session:*:context_usage` entries. Verify pressure messages appear in LLM proxy request logs at thresholds.
6. **batch_web_action verification:** Send "sign me up for 3 newsletters" via Telegram. Verify HITL confirmation prompt. After approval, verify batch executes and returns summary. Check D1 for individual sub-action audit entries.
7. **Workspace verification:** After R2 sync, verify container FUSE mount shows `tools/` and `agents/` directories. Verify BOOTSTRAP.md references context-management.md.

---

## Expected Impact on Newsletter Scenario

| Metric | Before (2026-03-26) | After (projected) |
|--------|---------------------|-------------------|
| Container spawns | 6 | 1-2 |
| Tool calls | 180 | 2-5 (1 batch + gmail check + mem_observe) |
| Session duration | 68 minutes | 5-10 minutes |
| Token consumption per spawn | 100-160K (context exhaustion) | 30-50K (comfortable) |
| Task completion | Partial (1 of 27 confirmed) | Full (20/20 batch + summary) |

---

## Phase 2-3 Roadmap (future specs)

### Phase 2 (Wave 14): R10 + Tool Discovery

- **R10 skill-scoped context profiles:** Extend SkillMetadata with `contextProfile` — scheduled briefings load full workspace, simple queries load minimal
- **tool_discover MCP tool:** Deferred tool loading — `tools/list` returns core 8-9 tools, remaining discoverable on demand. Revisit in v.6 when tool count grows beyond 30.
- **Enhanced pruning config:** More aggressive pruning for batch-heavy sessions

### Phase 3 (Wave 15): R12 Persistent Gateway

- Activate entrypoint Mode 2 (`OPENCLAW_MODE=gateway`)
- Container stays alive, Worker sends messages via HTTP
- Multi-turn compaction, session multiplexing, DO sticky addressing
- Eliminates cold-start, enables natural context management
