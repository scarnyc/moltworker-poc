# Long-Running Agent Task Resilience

## Context

On 2026-03-26, a user prompt ("sign me up for all the newsletters in newsletters.json") resulted in "No reply from agent." twice. Root cause: OC's 300s `timeoutSeconds` is too short for complex multi-step browser automation (25 newsletter signups = 100+ tool calls). OC exhausts its budget, produces no text response, and outputs a 21-byte timeout marker that our callback handler doesn't catch.

Investigation also revealed:
- `newsletter_sources.json` was missing from R2 (fixed — sync script run)
- OC's `thinkingDefault: "adaptive"` is a no-op for GPT-5.4 (OpenAI transformer doesn't pass `reasoning.effort`)
- No token observability in audit logs (can't measure reasoning waste)
- ClawdHub has vetted skills that directly address task tracking and checkpointing

## Scope

Five parts, ordered by effort:

1. **Config: Timeout bump** — 300s → 600s
2. **UX: Catch "No reply from agent."** — Replace with useful context in delegation-callback
3. **Workspace: PROGRESS.md protocol** — Native checkpointing + entrypoint fallback (no external skills)
4. **Prompts: GPT-5.4 techniques** — Completeness contract, multi-pass, checkpointing, reasoning calibration
5. **Reasoning: Fix adaptive passthrough + observability** — Make reasoning effort actually work

---

## Part 1: Timeout Bump (config only)

**Files:**
- `container/config/.openclaw/openclaw.json` — `timeoutSeconds: 300` → `600`
- `openclaw.json` (root reference) — same change

No code changes. OC default is 600s. Container `defaultSleepAfter` is 10m — 600s fits within.

---

## Part 2: Catch "No reply from agent." in delegation-callback

**File:** `src/handlers/delegation-callback.ts`

**Current behavior (lines 117-140):** When `rawResponse` is empty, sends a generic fallback. But "No reply from agent." is NOT empty — it's a 21-byte string that passes through to Telegram as-is.

**Change:** After line 114 (`const rawResponse = ...`), add a timeout marker detection step:

```
const TIMEOUT_MARKERS = ["No reply from agent.", "No reply from agent"];
const isTimeoutMarker = rawResponse.trim().length < 50 &&
    TIMEOUT_MARKERS.some(m => rawResponse.trim().startsWith(m));
```

When detected:
1. Query D1 for the last 10 audit entries matching `request_id = metadata.requestId`
2. Count tool calls, identify last tool used, compute elapsed time
3. Build a descriptive fallback: "Task timed out after N minutes. The agent made X tool calls (last: {tool} on {url}). Completed: {summary}. Try breaking this into smaller requests."
4. Check R2 for `stderr.log` and include last 200 chars if present
5. Audit-log as `telegram_delegation_timeout_marker`

**Existing functions to reuse:**
- `AuditLogger` (already instantiated in handler)
- `scrubPii()` + `filterCredentials()` for safe message construction
- `sendTelegramMessage` (already in deps)

---

## Part 3: Workspace-native PROGRESS.md protocol + OC heartbeat/memoryFlush

**Why no ClawdHub skills:** The ClawHavoc incident (341 malicious skills, 2,419 removed after audit) makes any third-party skill a supply chain risk incompatible with our 13 invariants. Instead, we extract the best patterns from vetted skills and embed them natively.

**Patterns extracted from (design inspiration only — no code imported):**
- `doing-tasks` (openclaw/skills official) — checkpoint-after-each-step pattern
- `context-checkpoint` (luluf0x) — timestamped workspace checkpoint files
- `task-status` (openclaw/skills) — heartbeat progress reporting
- `context-management` (openclaw/skills) — threshold-aware compaction handling

### 3a: PROGRESS.md workspace protocol

**File:** `workspace/PROGRESS.md` (new — synced to R2, visible to container via FUSE)

A simple structured file OC writes to during multi-step tasks:
```markdown
# Task Progress
## Current: Sign up for newsletters (7/25 complete)
- [x] AlphaSignal — subscribed via alphasignal.ai
- [x] The Batch — subscribed via deeplearning.ai
- [ ] TLDR AI — blocked: no email input found on tldr.tech/ai
- [ ] ...remaining items...
## Last checkpoint: 2026-03-26T14:33:00Z
## Status: in_progress | completed | timed_out
```

The entrypoint can read this file after OC exits and include it in `response.md` as a fallback if OC's stdout is empty or a timeout marker.

### 3b: Configure OC heartbeat + memoryFlush

**File:** `container/config/.openclaw/openclaw.json`

Current heartbeat config (already set):
```json
"heartbeat": {
    "every": "30m",
    "prompt": "Read HEARTBEAT.md. Check pending tasks..."
}
```

Changes needed:
- `memoryFlush.enabled` is already `true` — verify it writes to workspace before compaction
- Add explicit instruction in heartbeat prompt to also write PROGRESS.md state
- Consider reducing heartbeat interval to `10m` for long-running tasks (matches timeout ceiling)

### 3c: Entrypoint fallback using PROGRESS.md

**File:** `container/entrypoint.sh`

After OC exits, before writing `response.md`:
1. If `$LOCAL_RESPONSE` is empty or contains a timeout marker ("No reply from agent.")
2. Check if `$WORKSPACE/PROGRESS.md` exists
3. If yes, use its content as the response (gives user partial progress)
4. If no, fall back to existing behavior (stderr summary)

---

## Part 4: Prompt Engineering (GPT-5.4 techniques)

**Files:**
- `workspace/AGENTS.md` — Add execution guidelines section
- `workspace/SOUL.md` — Add resilience principles

**Techniques to embed (from OpenAI GPT-5.4 Prompt Guidance):**

### a) Completeness Contract + Checkpointing
> For multi-step tasks, maintain a running progress tracker. After completing each step, update your progress (e.g., "7/25 complete"). If you run out of time, your last progress update becomes the response — never return empty.

### b) Multi-Pass Approach
> Break large tasks into passes: (1) Plan — read the data source, list all items and prerequisites. (2) Execute — work through the list, checkpointing after each item. (3) Report — summarize completed, failed, and remaining items with structured output.

### c) Sparse Progress Updates
> Report progress at milestones (every 3-5 items), not after every action. Include: completed count, current item, blockers, what's next.

### d) Dependency Checks
> Before acting, verify prerequisites: does the file exist? Is the URL reachable? Is auth required? Map dependencies before executing.

### e) Empty Result Recovery
> If a tool returns an error or empty result, try 1-2 fallback strategies before reporting failure. Document what you tried.

### f) Reasoning Effort Calibration (NEW — from GPT-5.4 guide)
> Use low reasoning effort for deterministic tasks (form filling, navigation, file reads). Reserve high effort for ambiguous decisions, debugging, or multi-step planning. Don't think hard about things that are obvious.

### g) Checkpoint to PROGRESS.md
> For any multi-step task, maintain workspace/PROGRESS.md with a structured checklist. Update it after each completed step. If you run out of time, PROGRESS.md becomes the deliverable — the system will read it and report your partial progress to the user.

---

## Part 5: Reasoning Fix + Observability

### 5a: Fix reasoning effort passthrough

**File:** `src/routing/transformers/openai.ts`

**Gap found:** The OpenAI transformer (lines 31-36) does NOT explicitly handle `reasoning` parameters. The request body is spread with `...body`, so parameters MAY pass through implicitly, but this is undocumented and unreliable.

**Change:** Explicitly extract and pass `reasoning` from the request body:
```typescript
if (body.reasoning) {
    transformedBody.reasoning = body.reasoning;
}
```

**Also:** The Anthropic transformer already handles `thinking` correctly (lines 179-185). Google transformer maps `reasoning.effort` to `thinkingLevel` (lines 180-189). Only OpenAI needs the explicit fix.

### 5b: Add reasoning observability to audit log

**File:** `src/handlers/llm-proxy.ts`

**Change:** Enhance audit log entries (lines ~166-173 and ~269-272) to include reasoning parameters:
```typescript
details: JSON.stringify({
    model,
    provider: provider.name,
    path: pathSuffix,
    stream: !!body.stream,
    reasoningEffort: body.reasoning?.effort ?? body.thinking?.type ?? "none",
})
```

This lets us measure reasoning usage per session and identify waste.

### 5c: Consider per-model reasoning defaults

**Optional — assess after 5a/5b are deployed.** If GPT-5.4 still burns tokens on simple tasks, consider adding a Worker-side middleware that injects `reasoning: { effort: "low" }` for known-simple tool patterns (browser_fill, browser_navigate, workspace_ls).

---

## Verification

1. **Part 1:** Deploy config, send a simple Telegram message, verify OC runs for >5 min if needed
2. **Part 2:** Write unit test that simulates "No reply from agent." response in callback handler — verify it produces descriptive fallback with audit context
3. **Part 3:** Deploy PROGRESS.md protocol + entrypoint fallback → send a long task → verify PROGRESS.md is written and used as response fallback on timeout
4. **Part 4:** Deploy workspace prompt changes, send a multi-step task, verify OC reports progress before timeout
5. **Part 5:** Deploy reasoning fix, send a task, check audit log for `reasoningEffort` field. Compare token usage before/after.

## Test plan
- `pnpm test` — all existing tests pass + new tests for timeout marker detection
- `pnpm typecheck` — no type errors
- Integration: Send "sign me up for the first 3 newsletters in newsletter_sources.json" via Telegram, verify structured progress response
- Audit log: Verify `reasoningEffort` field appears in new LLM proxy entries
