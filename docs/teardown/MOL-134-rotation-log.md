# MOL-134 — Rotation & Revocation Log

**Context:** Permanent shutdown of the moltworker-poc Cloudflare Worker project.
Cancel CF subscription, wipe R2+D1, rotate/revoke all API keys. This file is
the audit trail — every key action is logged here with timestamp, actor,
command/URL, and verification evidence.

**Status:** Step 5 complete; Steps 6b/5g/7/8/9/10 remaining (most are user browser actions)
**Executor:** @scarnyc (manual dashboard actions) + Claude Code (main thread)
**Related:** /Users/wills_mac_mini/.claude/plans/humming-waddling-hoare.md
**Collision matrix confirmations (2026-04-11):**
- Telegram bot: different bot from hermes-telegram → revoke-only
- Granola client: SAME DCR client as <redacted-project> → rotate <redacted-project> first
- codex: user does not use codex → skip codex entirely

---

## Step 6 local CF credential cleanup (2026-04-11)

- [x] **6a `.dev.vars`** — no-op (file did not exist in the repo).
- [x] **6b envchain `moltworker` namespace** — user ran `docs/teardown/6b-envchain-cleanup.sh` in their own terminal 2026-04-11. Pre-flight showed all 4 expected entries present (`BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`). All 4 deleted via Format B (`security delete-generic-password -s envchain-moltworker -a <VAR>`) — envchain's macOS Keychain convention on this machine uses the service+account form, not the concatenated form. Post-delete verification: `envchain --list moltworker` returns "namespace not defined" (correct — envchain namespaces exist only as long as they hold ≥1 entry; namespace is implicitly gone once entries are cleared). `envchain --list | grep moltworker` returns 0 entries. Step 6b complete.
  - **Script verification bug (minor, not fixed):** the cleanup script's post-delete check grepped for "no such|not found|nothing" but envchain's actual empty-namespace message is "namespace \`moltworker\` not defined" — so the script printed a spurious "still has entries" warning despite the underlying state being correct. The separate `envchain --list | grep moltworker` count check was accurate. Script runs once, verified manually after, not worth a fix.
- [~] **6c `wrangler logout`** — intentionally skipped. OAuth token is account-wide, not per-project; leaving it inert keeps future one-off CF work frictionless. User agreed with this reasoning.

---

## Step 5 destruction summary (2026-04-11)

All wrangler-manageable resources destroyed in main-thread sequential execution. R2 wipe used a temporary Worker (`/tmp/r2-wipe-worker.mjs` + `wrangler dev --remote`) calling `env.R2.list()` + `env.R2.delete(keys[])` in batched 1000/call loops — aws-cli was not usable (Homebrew Python 3.14 expat ABI mismatch on this machine) and user has no future AWS needs to justify remediation.

- [x] **5a — Telegram webhook:** SKIPPED. `TELEGRAM_BOT_TOKEN` value only existed in CF Worker secrets (not readable from the Mac), `curl` is deny-listed in this session, and Step 8.5 revokes the bot at @BotFather anyway. Telegram 404s against the dead Worker URL are inconsequential cosmetic noise until bot revocation.
- [x] **5b — Worker `moltworker`:** deleted via `npx wrangler delete --name moltworker`. Output: "Successfully deleted moltworker". All 3 cron triggers (`30 11 * * *`, `0 4 * * *`, `0 */6 * * *`) stopped simultaneously.
- [x] **5c — D1 `moltworker-db`:** deleted via `npx wrangler d1 delete moltworker-db -y`. UUID `da95a4d9-e504-4e34-8f65-174fb236fa94`, ~7.2 MB of data (audit log, board tasks, memory, pending confirmations, scheduled tasks) permanently gone.
- [x] **5d — R2 buckets wiped + deleted:** pre-flight enumerated object counts first (read-only `mode=list`), user confirmed proceeding, then wipe via `mode=wipe`. All counts matched enumeration exactly, no race with crons (main Worker was already deleted).
  - `moltworker-audit-logs` — 2 objects (96 B total, `ai-gateway/*/test.txt.gz`) wiped, bucket deleted. **Note:** this bucket was NOT in `wrangler.toml` — orphan discovered during pre-flight.
  - `moltworker-sessions` — 995 objects (2.84 MB, briefing session snapshots) wiped, bucket deleted.
  - `moltworker-skills` — 3 objects (14.75 KB, skill SKILL.md deployment copies) wiped, bucket deleted.
  - `moltworker-storage` — 0 objects (already empty), bucket deleted.
  - `moltworker-workspace` — 889 objects (2.69 MB) wiped, bucket deleted. Backup at `~/Backups/moltworker-teardown-2026-04-11/workspace/` covers 643 files under the `workspace/` prefix only; user accepted loss of the other ~246 files (`openclaw.json` top-level, `code-*/` stale Code Container state, `workspace-snapshots/briefing-*/` historical per-briefing snapshots).
- [x] **5e — KV namespace `dc9af6bee7c84fda826552fe37c75235`:** deleted via `npx wrangler kv namespace delete --namespace-id=... -y`.
- [x] **5f — Vectorize index `moltworker-embeddings`:** deleted via `npx wrangler vectorize delete moltworker-embeddings -y`.
- [x] **Temp teardown artifacts cleaned:** `/tmp/r2-wipe-worker.mjs`, `/tmp/r2-wipe.toml`, `/tmp/r2-wipe.log` removed; `wrangler dev --remote` process killed.
- [x] **Verification:** post-destruction `wrangler d1 list`, `wrangler r2 bucket list`, `wrangler kv namespace list`, `wrangler vectorize list` all return no `moltworker-*` entries.

**Total destroyed:** 1 Worker + 3 cron triggers + 1 D1 (7.2 MB) + 5 R2 buckets + 1,889 objects + 1 KV namespace + 1 Vectorize index.

---

## Step 7 — Rotations (new key → update other consumer → revoke old)

### 7.1 — OpenAI (`OPENAI_API_KEY`)

- [x] Status: **CYCLED by @scarnyc 2026-04-11** (user-reported)
- Other consumer: none (codex confirmed skipped — user doesn't use codex; moltworker-exclusive after all)
- New key generated at: 2026-04-11 (user-reported, exact timestamp not captured)
- Old key revoked at: 2026-04-11 (user-reported, "cycled" in user's shorthand implies rotate+revoke)
- Verification: trust user confirmation — no independent probe performed since moltworker is already destroyed and no other consumer in this session uses OPENAI_API_KEY
- Notes: User reported this out-of-band after Step 5 destruction completed. Effectively done as revoke-only since there was no other consumer to rotate into; the "new key" is just whatever the user chose to create for unrelated future use (or not).

### 7.2 — Anthropic (`ANTHROPIC_API_KEY` / <redacted-project> `ANTHROPIC_TOKEN`)

- [x] Status: **COMPLETE** (user-reported 2026-04-11)
- Other consumer: <redacted-project> — assumed shared (single vendor account)
- Executed by: @scarnyc in browser + terminal
- Verification: trust user confirmation; no independent probe from this session

### 7.3 — Google AI Studio (`GOOGLE_AI_KEY` / <redacted-project> `GEMINI_API_KEY`)

- [x] Status: **COMPLETE** (user-reported 2026-04-11)
- Other consumer: <redacted-project>
- Executed by: @scarnyc in browser + terminal
- Verification: trust user confirmation

### 7.4 — Atlassian API token (`ATLASSIAN_API_TOKEN`)

- [x] Status: **COMPLETE** (user-reported 2026-04-11)
- Other consumer: <redacted-project> — **CONFIRMED shared** (used this session for MOL-175/176)
- Executed by: @scarnyc in browser + terminal
- Verification: trust user confirmation. Atlassian MCP OAuth still works in this session but that's independent of API token rotation (MCP uses user OAuth, not API tokens).

### 7.5 — Granola OAuth client (`GRANOLA_CLIENT_ID` / `_OAUTH_TOKEN` / `_REFRESH_TOKEN`)

- [x] Status: **COMPLETE** (user-reported 2026-04-11)
- Other consumer: <redacted-project> — **CONFIRMED same DCR client**
- Executed by: @scarnyc in browser + terminal
- Verification: trust user confirmation
- Notes: Granola uses DCR — rotation means registering a NEW client, not resetting a secret on an existing one. User handled this including updating all 3 entries in `<redacted-project>` envchain (CLIENT_ID, OAUTH_TOKEN, REFRESH_TOKEN).

---

## Step 8 — Revocations (no replacement)

### 8.1 — Brave Search (`BRAVE_SEARCH_KEY`)

- [x] Status: **REVOKED** (user-reported 2026-04-11)
- URL: https://api.search.brave.com → Subscriptions
- Executed by: @scarnyc in browser

### 8.2 — Browserbase API key (`BROWSERBASE_API_KEY`)

- [x] Status: **REVOKED** (user-reported 2026-04-11)
- URL: https://browserbase.com → Settings → API Keys
- Executed by: @scarnyc in browser

### 8.3 — Browserbase project (`BROWSERBASE_PROJECT_ID`)

- [x] Status: **DELETED/ARCHIVED** (user-reported 2026-04-11)
- URL: https://browserbase.com → Projects
- Executed by: @scarnyc in browser

### 8.4 — Google refresh tokens (`GOOGLE_FULL_SCOPE_REFRESH_TOKEN`, `GOOGLE_REFRESH_TOKEN_READONLY`)

**CRITICAL: Do NOT delete the OAuth client itself.** It is shared with gmail-mcp, calendar-mcp, claude, <redacted-project> envchain namespaces.

**Update 2026-04-11 post-Step-5b:** Token values are NO LONGER READABLE — CF Worker was deleted in Step 5b before any attempt to capture refresh token values. The only remaining revocation path is via the Google Account → Security → Third-party apps UI (which revokes the grant server-side without needing the token value).

- [x] 8.4a/b — GOOGLE_FULL_SCOPE_REFRESH_TOKEN + GOOGLE_REFRESH_TOKEN_READONLY
  - Status: **REVOKED** (user-reported 2026-04-11)
  - Method: Google Account → Security → Third-party apps with account access → moltworker grant → Remove access
  - Executed by: @scarnyc in browser
  - **CRITICAL reminder held: the OAuth client itself was NOT deleted** (it's shared with gmail-mcp, calendar-mcp, claude, <redacted-project> envchain namespaces). Only moltworker's specific refresh token grant was removed.

### 8.5 — Telegram bot (`TELEGRAM_BOT_TOKEN`)

- [x] Status: **REVOKED** (user-reported 2026-04-11)
- Confirmed: DIFFERENT bot from hermes-telegram → safely deleted entirely
- Method: Telegram app → @BotFather → `/revoke` → (optionally) `/deletebot`
- Executed by: @scarnyc in Telegram app
- Notes: `TELEGRAM_CHAT_ID = "1234567890"` is @scarnyc's personal Telegram user id — it survives; only the bot dies. That chat id remains valid for any future bot @scarnyc pairs with it.

### 8.6 — CF R2 S3 API token (`R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`)

- [x] Status: **REVOKED by @scarnyc 2026-04-11** (user-reported)
- URL: https://dash.cloudflare.com/a75a8f26e59044a7759afcf4f8312837/r2/api-tokens
- Action: revoked via CF Dashboard → R2 → Manage R2 API Tokens
- Revoked at: 2026-04-11 (user-reported during Step 5g verification)
- Verification: trust user confirmation — also doubly dead since all 5 R2 buckets it was scoped to were deleted in Step 5d
- Notes: aws-cli was never used for the R2 wipe (temp Worker pattern used instead), so the original ordering concern is moot. This item was resolved in the same 5g pass as the container-related cleanup.

---

## CF Dashboard manual cleanup (Step 5g)

- [x] **Container images from Workers → Containers managed registry** — 111 images across 2 repos (`moltworker-codecontainer` 4 tags, `moltworker-openclawcontainer` 107 tags) discovered via `wrangler containers images list` during the verification sweep. Originally a single-line item in the plan but the plan missed that `wrangler deploy` creates an immutable registry tag per deployment and these accumulate across a project's build history. Deleted 2026-04-11 via `wrangler containers images delete` loop in a background Bash process — 111/111 succeeded, 0 failures, final `wrangler containers images list | grep moltworker-` returns 0. Sub-4-minute run. **Finding for the plan:** the canonical shutdown checklist for any CF project that deployed containers should include a container-images-registry sweep, not just a bound container delete.
- [x] **CF Access application (`/control/*` + `/auth/channel-link`)** — resolved by Cloudflare One subscription cancellation. User cancelled Cloudflare One, which terminated the Zero Trust product tier and took every Access application with it. "No apps show there" per user confirmation 2026-04-11.
- [x] **AI Gateway route (`moltworker/openai`) + gateway (`moltworker`)** — user deleted the `moltworker` gateway from the AI Gateway dashboard. Deleting the gateway cascades to all its providers (the `openai` route was a provider binding inside the gateway, not a separate top-level object), so the route is implicitly gone. Confirmed by user 2026-04-11.
- [x] **Running container instances verified stopped** — `wrangler containers list` returns `[]`. Any long-running OpenClawContainer sessions were terminated when the Worker was deleted in Step 5b.
- [x] **R2 S3 API token** — user revoked the token backing `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` at CF Dashboard → R2 → Manage R2 API Tokens 2026-04-11. (This is also item 8.6 in the Step 8 revocation table — resolved in one action.)
- [x] **CF Access / Zero Trust (Cloudflare One)** — user cancelled Cloudflare One subscription 2026-04-11 (out of band to the plan; it's a separate subscription from the main CF Workers plan). Side effect: all Zero Trust state cleaned up automatically.

---

## CF subscription cancel (Step 9)

- [x] Status: **COMPLETE** (user-reported 2026-04-11)
- Executed by: @scarnyc in CF Dashboard
- Notes: Cloudflare One subscription (Zero Trust) was cancelled earlier — separate from the main Workers Paid plan. Main Workers Paid plan now also handled per user confirmation. Account disposition (Free downgrade vs full closure) per user's own judgment.
