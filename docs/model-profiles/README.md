# Model Routing Profiles

Snapshots of the OpenClaw model routing configuration for quick swaps between primary models.

## Active Profile

**Claude Opus 4.6 primary** (`claude-primary.json`) — activated 2026-03-30

## How to Swap

Two files must be edited (they must stay in sync):
- `openclaw.json` (root reference config)
- `container/config/.openclaw/openclaw.json` (deployed container config)

### Switch to a profile

1. Copy the `model` block from the desired profile JSON into both config files (lines 46-49)
2. Update `container/Dockerfile` cache-bust string (line 25) to force COPY rebuild
3. Run tests: `pnpm test`
4. Deploy: `npx wrangler deploy` + Docker rebuild

### Files that change per swap

| File | What changes |
|------|-------------|
| `openclaw.json:47-48` | `primary` and `fallbacks` values |
| `container/config/.openclaw/openclaw.json:47-48` | Same (must match) |
| `container/Dockerfile:25` | Cache-bust string (any unique value) |

### Files that do NOT change

- `src/agent/loop.ts` — Worker agent loop always uses GPT (hardcoded to OpenAI endpoint)
- Model definitions array — all 3 models stay declared regardless of which is primary
- `thinkingDefault: "adaptive"` — applies to whichever model is primary
- `compaction.model` — always Gemini Flash Lite (cheap summarization)

## Available Profiles

| Profile | Primary | Fallbacks | Output $/MTok | maxTokens |
|---------|---------|-----------|--------------|-----------|
| `gpt-primary.json` | GPT-5.4 | Opus 4.6 → Flash Lite | $15 | 32,768 |
| `claude-primary.json` | Opus 4.6 | GPT-5.4 → Flash Lite | $25 | 16,384 |

## Prerequisites by Profile

- **GPT primary**: `OPENAI_API_KEY` must be set (`wrangler secret put`)
- **Claude primary**: `ANTHROPIC_API_KEY` must be set (`wrangler secret put`)
- **Both**: `GOOGLE_AI_KEY` for Gemini fallback/summarization
