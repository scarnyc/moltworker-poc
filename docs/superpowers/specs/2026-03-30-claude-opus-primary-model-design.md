# Design: Switch Primary Model to Claude Opus 4.6

**Date:** 2026-03-30
**Status:** Draft
**Author:** Claude (brainstorming session)

## Context

Experimenting with Anthropic Claude Opus 4.6 as the primary model for the OpenClaw agent runtime. GPT-5.4 demotes to secondary (first fallback), Gemini 3.1 Flash Lite remains tertiary. Two-week experiment.

**Current:** `gpt-5.4` (primary) → `claude-opus-4-6` (fallback) → `gemini-3.1-flash-lite` (fallback)
**Target:** `claude-opus-4-6` (primary) → `gpt-5.4` (fallback) → `gemini-3.1-flash-lite` (fallback)

## Pricing Analysis

| Model | Output $/MTok | maxTokens | Worst-case/request |
|-------|--------------|-----------|-------------------|
| Opus 4.6 | $25 | 16,384 | $0.41 |
| GPT-5.4 | $15 | 32,768 | $0.49 |
| Gemini Flash Lite | $1.50 | 8,192 | $0.012 |

Thinking tokens are billed as regular output at $25/MTok. The 16K `maxTokens` cap on Opus is a deliberate cost guardrail — no change.

## Adaptive Reasoning Status

- `thinkingDefault: "adaptive"` already set in openclaw.json — GA on Opus 4.6
- `thinking: { type: "adaptive" }` passed through by Anthropic transformer (not an abstraction — real API param)
- `output_config: { effort: "high" }` also passed through for effort control
- Thinking blocks stripped from responses before agent sees them
- `budget_tokens` deprecated on Opus 4.6 — adaptive manages it automatically
- **No new beta headers needed** — extended thinking is GA; `interleaved-thinking-2025-05-14` deprecated on 4.6
- Existing `anthropic-beta: prompt-caching-2024-07-31` header still correct for caching (separate concern)

## Changes

### 1. OpenClaw Config (2 files, identical edit)

**Files:**
- `openclaw.json` (root reference)
- `container/config/.openclaw/openclaw.json` (deployed)

**Edit (lines 46-49):**
```json
"model": {
    "primary": "moltworker/claude-opus-4-6",
    "fallbacks": ["moltworker/gpt-5.4", "moltworker/gemini-3.1-flash-lite"]
}
```

Model definitions array unchanged — all 3 models already declared with correct `api` overrides. `maxTokens: 16384` stays as-is.

### 2. Worker Agent Loop Default

**File:** `src/agent/loop.ts` (line 101)

Update stale default: `gpt-4.5-preview` → `gpt-5.4`. NOT Claude — this path's `callModel()` is hardcoded to the OpenAI AI Gateway endpoint and would break with a non-OpenAI model.

Also update JSDoc on line 64.

### 3. Agent Loop Test

**File:** `test/unit/agent-loop.test.ts` (line 161)

Update assertion: `gpt-4.5-preview` → `gpt-5.4`.

### 4. Docker Cache Bust

**File:** `container/Dockerfile` (line 25)

Update cache-bust string to force COPY layer rebuild:
```dockerfile
RUN mkdir -p /root/.openclaw && echo "rebuild-2026-03-30-claude-primary" > /dev/null
```

### 5. Config Preservation (3 approaches)

**A) Git history** — automatic via the commit.

**B) Model routing profiles** — new `docs/model-profiles/` directory:
- `gpt-primary.json` — snapshot of GPT-5.4 primary config (model section only)
- `claude-primary.json` — snapshot of Claude Opus 4.6 primary config
- `README.md` — swap procedure: which files, which lines, deploy steps, rollback

**C) Companion reference** — the `README.md` in profiles dir serves as inline reference (JSON doesn't support comments, OpenClaw's `.strict()` schema rejects unknown keys).

## What Does NOT Change

- `src/routing/provider-config.ts` — `claude-*` → Anthropic already wired
- `src/routing/transformers/anthropic.ts` — complete, tested, GA features
- `src/handlers/llm-proxy.ts` — multi-provider routing works
- `compaction.model` — stays on `moltworker/gemini-3.1-flash-lite`
- Model definitions array — all 3 already declared
- No new beta headers, no new dependencies, no type changes
- `thinkingDefault: "adaptive"` — already configured

## Prerequisite

`ANTHROPIC_API_KEY` must be set via `wrangler secret put ANTHROPIC_API_KEY` before deploying. Without it, every primary call fails with 401 and falls through to GPT-5.4.

## Verification

1. `pnpm test` — all tests pass (only agent-loop assertion changes)
2. `pnpm typecheck` — no type changes
3. Smoke test LLM proxy post-deploy:
   ```bash
   curl -X POST https://moltworker.moltworkers.workers.dev/api/sandbox/llm/v1/chat/completions \
     -H "Authorization: Bearer <SANDBOX_AUTH_TOKEN>" \
     -H "Content-Type: application/json" \
     -d '{"model":"claude-opus-4-6","messages":[{"role":"user","content":"Say hello"}]}'
   ```
4. Send Telegram message to bot, check D1 audit for `provider="anthropic"` in `llm_proxy_request`

## Rollback

Revert both `openclaw.json` files (swap primary/fallback back), commit, deploy Worker + rebuild Docker. Config-only — no code risk. The model profiles directory makes the swap a documented 2-line edit.
