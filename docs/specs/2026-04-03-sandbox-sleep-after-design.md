# MOL-97: Configurable SANDBOX_SLEEP_AFTER Env Var

**Date:** 2026-04-03
**Status:** Designed (not yet implemented)
**JIRA:** MOL-97

## Problem

The `sleepAfter` value (container inactivity timeout) is hardcoded at `"10m"` in two places:
- `src/container/openclaw-do.ts:22` — DO class property
- `src/containers/code-container.ts:61` — `getCodeContainerConfig()` return value

Changing the timeout requires a code deploy.

## Production Analysis

Queried production D1 (2026-04-03) to validate the JIRA ticket's cost assumptions:

| Cron | What it does | Container spawned? | sleepAfter impact |
|------|-------------|-------------------|-------------------|
| `0 * * * *` (hourly) | Queries `scheduled_tasks` — **0 rows exist** | No | None (no-op) |
| `30 11 * * *` (briefing) | Spawns container, polls response, calls `container.destroy()` | Yes, but explicitly destroyed | None (destroyed immediately) |
| `0 4 * * *` (consolidation) | Runs Gemini Flash Lite directly | No container | N/A |

**Finding:** The only path where `sleepAfter` costs money is **Telegram interactive sessions** — each conversation has a 10m idle tail after the container process exits. The ticket's primary lever (cron frequency reduction) has zero cost impact today.

## Design

### Scope

- Add `SANDBOX_SLEEP_AFTER` Worker env var (default: `"10m"`)
- Wire into both `openclaw-do.ts` and `code-container.ts`
- Add duration validation utility
- Compute `MAX_EXTENSIONS` dynamically to preserve 2h hard cap
- **Skip** cron frequency reduction (hourly cron is a no-op)
- **Skip** cron/interactive differentiation (briefing already destroys explicitly)

### Implementation

#### 1. Add to Env type and wrangler.toml

`src/types.ts` — Add `SANDBOX_SLEEP_AFTER?: string` (optional, falls back to "10m")
`wrangler.toml` — Add `SANDBOX_SLEEP_AFTER = "10m"` to `[vars]`

#### 2. Duration validation utility

`src/container/activity-policy.ts` (co-located with existing sleep policy):

```typescript
const SLEEP_AFTER_RE = /^\d+[mh]$/;

export function parseSleepAfter(value: string): string {
  if (!SLEEP_AFTER_RE.test(value)) {
    throw new Error(`Invalid SANDBOX_SLEEP_AFTER format: "${value}" (expected e.g. "3m", "10m", "1h")`);
  }
  return value;
}

export function parseSleepAfterMinutes(value: string): number {
  const num = parseInt(value, 10);
  return value.endsWith("h") ? num * 60 : num;
}

export function getMaxExtensions(sleepAfterStr: string): number {
  const minutes = parseSleepAfterMinutes(sleepAfterStr);
  return Math.ceil(120 / minutes); // Target ~2h hard cap
}
```

#### 3. Wire into OpenClawContainer DO

`src/container/openclaw-do.ts`:

```typescript
export class OpenClawContainer extends Container<Env> {
  enableInternet = true;
  sleepAfter = "10m";

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (env.SANDBOX_SLEEP_AFTER) {
      this.sleepAfter = parseSleepAfter(env.SANDBOX_SLEEP_AFTER);
    }
  }
  // onActivityExpired: use getMaxExtensions(this.sleepAfter) instead of MAX_EXTENSIONS constant
}
```

**Why constructor:** Container SDK reads `this.sleepAfter` when setting the initial alarm during `start()`. By the time `onStart()` fires, the alarm is already set. The constructor runs before any alarm setup.

#### 4. Wire into code-container.ts

Update `getCodeContainerConfig()` to accept optional `sleepAfter` param.
Update call site in `code-delegation.ts` to pass `env.SANDBOX_SLEEP_AFTER`.

#### 5. Tests

- `activity-policy.test.ts` — parseSleepAfter validation, getMaxExtensions computation
- `code-container.test.ts` — getCodeContainerConfig with/without sleepAfter param

### Files to modify

1. `src/types.ts` — Add `SANDBOX_SLEEP_AFTER?: string`
2. `wrangler.toml` — Add var
3. `src/container/activity-policy.ts` — Add parse + dynamic max extensions
4. `src/container/openclaw-do.ts` — Constructor override
5. `src/containers/code-container.ts` — Accept optional param
6. `src/handlers/code-delegation.ts` — Pass env var
7. `test/unit/activity-policy.test.ts` — New tests
8. `test/unit/code-container.test.ts` — Updated tests

### Verification

1. `pnpm test` — all tests pass
2. `pnpm typecheck` — clean
3. `pnpm lint` — clean
4. Set `SANDBOX_SLEEP_AFTER = "3m"` locally, verify container logs show 3m timeout

## JIRA Ticket Reconciliation

| Ticket task | Decision |
|------------|----------|
| 1. Reduce cron frequency | **Skip** — hourly cron is a no-op (0 scheduled tasks) |
| 2. Add SANDBOX_SLEEP_AFTER env var | **Implement** |
| 3. Differentiate cron vs interactive | **Skip** — briefing destroys explicitly; scheduled unused |
| 4. Verify code-container.ts path | **Implement** — wire it properly |
