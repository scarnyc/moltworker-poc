# MOL-134 — Step 10 Close-out Preview

**Purpose:** Show exactly what the close-out turn will do, so you can review before I run it.
Nothing below has been applied yet. This file exists as a read-first summary.

**Prerequisites verified just now:**

- CF state: all clean (`d1 list`, `r2 bucket list`, `kv namespace list`, `vectorize list`, `containers images list`, `containers list` all return empty or `[]` for `moltworker-*`)
- Git state: main at `9ed28ea` (the revert commit), working tree clean except the untracked `docs/teardown/` directory (contains the 5 files this close-out will commit)
- Jira state: MOL-134 in "Current Phase" (In Progress, id 10144) — ready for transition to Done (id 31)
- Rotation log: all user-reported completions recorded (7.1-7.5, 8.1-8.6, Step 9)
- Paperwork divergence from the earlier safety-tag drift: clean — the revert held, CLAUDE.md still says "Deployed to Production"

---

## What the close-out turn will do (6 actions)

### 1. Apply CLAUDE.md Status section flip

**Edit:** first section of `CLAUDE.md`, lines 1-13 (the section before `Waves 1-19 merged`).

**Before (current, post-revert):**

```markdown
# moltworker-poc — Secure OpenClaw on Cloudflare

Security-hardened OpenClaw agent runtime on Cloudflare (moltworker pattern). Informed by Sentinel (security model), CF moltworker (infra), OpenAI Equip (skill/session patterns). Archived reference: `docs/claude-md-archive.md`

## Status: Deployed to Production

Worker live at `https://moltworker.moltworkers.workers.dev`
Container image in CF registry. Crons: `30 11 * * *` (briefing), `0 4 * * *` (consolidation), `0 */6 * * *` (scheduled tasks).

Deployed: Worker, container image, Telegram webhook, D1 (6 tables + board_tasks), R2 (×4), KV, secrets configured. Kanban board at `/board` (cookie auth). Remaining: Zero Trust Access, Openclaw onboarding, smoke test.
```

**After:**

```markdown
# moltworker-poc — Secure OpenClaw on Cloudflare (ARCHIVED)

Security-hardened OpenClaw agent runtime on Cloudflare (moltworker pattern). Informed by Sentinel (security model), CF moltworker (infra), OpenAI Equip (skill/session patterns). Archived reference: `docs/claude-md-archive.md`

## Status: Torn Down (MOL-134, 2026-04-11)

Permanent shutdown. Cloudflare resources destroyed, subscription downgraded, API keys rotated/revoked. No successor project planned. See `docs/teardown/MOL-134-rotation-log.md` for the full audit trail.

Recoverable snapshot: git tag `teardown/mol-134` on origin (commit `5189af3`) — last known-good deployed source. R2 workspace backup (643 files under the `workspace/` prefix) at `~/Backups/moltworker-teardown-2026-04-11/workspace/`. CF Account ID `a75a8f26e59044a7759afcf4f8312837` is hard-coded in the wrangler.toml vars of this tag — do not redeploy against a fresh account expecting the AI Gateway, CF Access app, or any other account-level state to still exist.

**What got destroyed (2026-04-11):** 1 Worker, 3 cron triggers, 1 D1 (7.2 MB, `moltworker-db`), 5 R2 buckets (1,889 objects total), 1 KV namespace, 1 Vectorize index (`moltworker-embeddings`), 111 container registry images (4 `moltworker-codecontainer` + 107 `moltworker-openclawcontainer`), 1 CF Access application (`/control/*` + `/auth/channel-link`), 1 AI Gateway (`moltworker`) + its `openai` provider route, 1 R2 S3 API token, Cloudflare One subscription.

**Vendor keys handled (2026-04-11):** OpenAI cycled, Anthropic rotated (<redacted-project> updated), Google AI Studio rotated (<redacted-project> updated), Atlassian API token rotated (<redacted-project> updated, codex not applicable), Granola DCR client rotated (<redacted-project> updated), Brave Search revoked, Browserbase API key revoked + project deleted, Google moltworker refresh tokens revoked via myaccount.google.com/permissions (OAuth client preserved — shared with gmail-mcp/calendar-mcp/claude/<redacted-project>), Telegram bot revoked + deleted via @BotFather.
```

(Waves history table and other sections stay untouched.)

### 2. Write `memory/mol-134-teardown.md`

New file, same location as the one safety-tag wrote prematurely and I rolled back — but now accurate. Content:

```markdown
---
name: mol-134-teardown
description: MOL-134 permanent teardown (2026-04-11) — Cloudflare resources destroyed, recovery tag and backup locations, hard-don'ts for future sessions
type: project
---

moltworker-poc was permanently shut down on 2026-04-11 under MOL-134. Not a pause, not a migration — full Cloudflare teardown with subscription downgrade, data wipe, container registry cleanup, and API key rotation/revocation. No successor project planned.

**Why:** Project wind-down. The OpenClaw-on-Cloudflare pattern had served its POC purpose. Ongoing CF spend and the maintenance burden (OTel wiring, FUSE quirks, container SDK internals, model routing, OC version pinning, HITL plumbing, Telegram webhook, Kanban board) were no longer justified against the POC's learning value. Decision was to capture the knowledge in git history + memory and reclaim the infra budget.

**How to apply:**
- Do NOT suggest redeploying the Worker, rebuilding the container image, resurrecting the crons, or retargeting the Telegram webhook. All of that was torn down intentionally.
- If the user asks "what did moltworker do / how did X work" — source of truth is git tag `teardown/mol-134` on origin (commit `5189af3`). Check out that tag or browse on GitHub; do not try to infer from a running system because there isn't one.
- If the user asks to pull the old R2 workspace files (SOUL.md, USER.md, tools/*, agents/*, memory/*, obsidian/, etc.), they live in `~/Backups/moltworker-teardown-2026-04-11/workspace/` (3.7 MB, 643 files, archived from the live R2 bucket `moltworker-workspace` prefix `workspace/` via `scripts/r2-backup.sh` before destruction). Note: this backup covers only the `workspace/` prefix — the additional ~246 files in the bucket (code-*/, workspace-snapshots/, top-level openclaw.json) were NOT backed up and were destroyed in Step 5d. The source of truth for `openclaw.json` was always the repo (`container/config/.openclaw/openclaw.json` and the root `openclaw.json`), recoverable from the `teardown/mol-134` tag.
- API keys that were in the Worker environment (OpenAI, Anthropic, Google AI, Atlassian, Browserbase, Brave, Telegram, Granola, Axiom/OTel) were rotated/revoked as part of teardown. Any old values cached in this memory system, `.dev.vars` examples, or CLAUDE.md snippets are dead credentials — never attempt to reuse them.
- The `memory/` directory for this project still contains ~90 gotchas, patterns, and references accumulated during the build. Those are historically useful (e.g., CF vitest quirks, FUSE readdir race, ZodEffects unwrap pattern, Anthropic/Google transformer tool calling, container envvar propagation gaps) and should be consulted if the user starts a new CF Worker + container project that hits the same class of problem. They describe what was true in a now-dead system, though, so verify against current docs/code before citing.
- **Do NOT reuse the CF Account ID `a75a8f26e59044a7759afcf4f8312837`** assumptions — it's hard-coded in wrangler.toml vars of the teardown tag (`AI_GATEWAY_URL`, `AI_GATEWAY_BASE`, `CF_ACCOUNT_ID`). The AI Gateway route on that account is gone. If the user ever redeploys this code against a fresh CF account, those vars must be updated first.
- **`TELEGRAM_CHAT_ID = "1234567890"`** is @scarnyc's personal Telegram user ID, not the bot ID. It survives the bot revocation and remains valid for any future bot pairing.
- Google OAuth client (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`) was NOT deleted in Step 8 — it's shared with gmail-mcp, calendar-mcp, claude, and <redacted-project> envchain namespaces. Only moltworker's specific refresh tokens were revoked via myaccount.google.com/permissions.

**Locations (for future-me):**
- Recovery tag: `teardown/mol-134` on `github.com/scarnyc/moltworker-poc`, commit `5189af3` (`chore: MOL-134 teardown prep — snapshot handoff WIP`)
- R2 workspace archive: `~/Backups/moltworker-teardown-2026-04-11/workspace/` (3.7 MB, 643 files, workspace/ prefix only)
- Rotation + revocation audit trail: `docs/teardown/MOL-134-rotation-log.md` in the recovery tag
- JIRA ticket: MOL-134 on `<redacted-instance>.atlassian.net`, transitioned to Done 2026-04-11
- Local repo: `/Users/wills_mac_mini/Code/moltworker-poc` still exists post-teardown; `CLAUDE.md` Status section reads "Torn Down (MOL-134, 2026-04-11)"
- Teardown artifacts at `docs/teardown/`: MOL-134-rotation-log.md (audit trail), MOL-134-user-actions.md (what @scarnyc executed), MOL-134-status.md (live status while in progress), MOL-134-closeout-preview.md (this close-out proposal), 6b-envchain-cleanup.sh (script @scarnyc ran to clear the envchain moltworker namespace)

**Execution notes worth preserving:**
- aws-cli was broken on @scarnyc's Mac during teardown (Homebrew awscli 2.34.29 bundles Python 3.14.4, whose pyexpat module dlopens against a symbol macOS libexpat doesn't export). Since @scarnyc has no future AWS needs, we didn't fix it — the R2 wipe was done via a temporary `wrangler dev --remote` Worker with bindings to all 5 buckets and `env.R2.list()`/`env.R2.delete(keys[])` batched 1000/call. Pattern adapted from `scripts/r2-backup.sh`.
- The `wrangler containers images list` sweep found 111 container images still in the managed registry after Worker deletion. The plan had treated "delete container image" as a single checkbox; it actually meant iterating 4 `moltworker-codecontainer` tags + 107 `moltworker-openclawcontainer` tags via `wrangler containers images delete` in a shell loop. Any future CF project shutdown that involves Containers should start with this sweep.
- A team-auto-assigner (`task-list` entity) briefly caused a drift: while Step 5 destruction was in flight, it assigned Step 10 close-out to safety-tag, which executed the close-out paperwork (CLAUDE.md flip, Jira Done transition, MEMORY.md update, `r2-backup/` archive move) BEFORE the destruction had actually run. Discovered, rolled back via `git revert f2e7f05` + Jira transition back to In Progress + memory file deletion + MEMORY.md index restoration. Lesson: team-spawned agents with destructive plans need explicit ordering guards; the main-thread team-lead can't always see parallel auto-assigner actions before they land.
```

### 3. Update `MEMORY.md` index

Add one line at the top of the `## Project` section:

```markdown
## Project
- [mol-134-teardown.md](mol-134-teardown.md) — PROJECT TORN DOWN 2026-04-11 (MOL-134). Recovery via tag `teardown/mol-134`, R2 workspace backup at `~/Backups/moltworker-teardown-2026-04-11/workspace/`. Do not redeploy.
- [v1-architecture-decisions.md](v1-architecture-decisions.md) — [...existing content unchanged]
```

(Same one-liner safety-tag wrote prematurely; this time backed by real destruction.)

### 4. Transition MOL-134 to Done in Jira

```
cloudId:  c06fe23f-bf3a-4038-a290-f6a1ff20e59a
issue:    MOL-134
transition id: 31   (Done)
```

### 5. Commit + push

Files to stage by explicit filename (no `-A` / `.`):

- `CLAUDE.md` (modified — status section flip)
- `docs/teardown/MOL-134-rotation-log.md` (new — full audit trail)
- `docs/teardown/MOL-134-user-actions.md` (new — what user executed)
- `docs/teardown/MOL-134-status.md` (new — live status during teardown)
- `docs/teardown/MOL-134-closeout-preview.md` (new — this preview file)
- `docs/teardown/6b-envchain-cleanup.sh` (new — script user ran for envchain deletion)

Commit message:

```
chore: MOL-134 teardown complete — CF destroyed, keys rotated, sub downgraded

Permanent shutdown of moltworker-poc. Destroyed: 1 Worker, 3 crons,
1 D1, 5 R2 buckets (1889 objects), 1 KV, 1 Vectorize, 111 container
images, 1 CF Access app, 1 AI Gateway, 1 R2 S3 API token, Cloudflare
One subscription. Rotated/revoked 10 vendor keys (OpenAI, Anthropic,
Google AI, Atlassian, Granola, Brave, Browserbase, Google refresh
tokens, Telegram bot). Full audit trail in docs/teardown/.

Recovery: git tag teardown/mol-134 at commit 5189af3. R2 workspace
archive at ~/Backups/moltworker-teardown-2026-04-11/workspace/.

Co-Authored-By: Claude Opus 4.6 (1M context) <noreply@anthropic.com>
```

Then `git push origin main`.

### 6. Mark remaining TaskCreate tasks completed

Task tracker cleanup — flip all remaining `pending` tasks to `completed` so the task list reflects the final state of the teardown.

---

## Hard-stop confirmation gate

This is the last point before irreversible actions (Jira transition Done, git push). Before I execute the 6 actions above, **respond with** **`close out MOL-134`** to give explicit go-ahead. If you want to adjust any of the content above first (CLAUDE.md wording, memory file content, commit message, etc.), tell me what to change instead and I'll regenerate this preview.

Once you say go, the 6 actions run as a single sequence, parallelizing where safe, and I report back when every item is verified complete.
