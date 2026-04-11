# MOL-134 — User Action List (Post-Phase-B)

**Generated 2026-04-11** after Cloudflare destruction completed in the main thread.
Companion to `docs/teardown/MOL-134-rotation-log.md` (which is the audit trail to fill
in as you execute each step below).

---

## Status after Phase B

**Destroyed (wrangler-driven, all complete):**

- 1 Worker (`moltworker`)
- 3 cron triggers (briefing `30 11 * * *`, consolidation `0 4 * * *`, scheduled tasks `0 */6 * * *`)
- 1 D1 database (`moltworker-db`, ~7.2 MB — audit log, board tasks, memory, pending confirmations, scheduled tasks)
- 5 R2 buckets:
  - `moltworker-audit-logs` — 2 objects (96 B)
  - `moltworker-sessions` — 995 objects (2.84 MB)
  - `moltworker-skills` — 3 objects (14.75 KB)
  - `moltworker-storage` — 0 objects
  - `moltworker-workspace` — 889 objects (2.69 MB)
- 1,889 total R2 objects
- 1 KV namespace (`dc9af6bee7c84fda826552fe37c75235`)
- 1 Vectorize index (`moltworker-embeddings`)

**Verified via:** `wrangler d1 list`, `wrangler r2 bucket list`, `wrangler kv namespace list`, `wrangler vectorize list` — all return no `moltworker-*` entries.

**Strategy change from the approved plan:**

- **aws-cli was not used.** Homebrew's `awscli 2.34.29` crashes on this machine at Python import time (Python 3.14 `pyexpat.so` links against a newer libexpat symbol than macOS ships). You stated no future AWS needs, so instead of fixing it, I switched the R2 wipe to the temp-Worker pattern (identical to what `scripts/r2-backup.sh` already uses for enumeration). One short-lived `wrangler dev --remote` Worker with bindings to all 5 buckets, two endpoints (`?mode=list` for read-only pre-flight and `?mode=wipe` for the actual delete using `env.R2.delete(keys[])` batched 1000/call). Worked cleanly, pre-flight counts matched wipe counts exactly.
- **Step 5a (Telegram webhook delete) was skipped.** `TELEGRAM_BOT_TOKEN` value only existed inside CF Worker secrets, `curl` is deny-listed in my shell, and Step 8.5 below revokes the bot via @BotFather anyway. Telegram will 404 against the dead Worker URL until you revoke the bot — that's cosmetic noise, not a real issue.
- **`wrangler logout` (Step 6c) will be skipped** — see section C below.

---

## Remaining work (you drive these; I'll track in the rotation log)

### A. CF Dashboard cleanup (Step 5g — ~5 min browser work)

Direct links below. All paths are on `account a75a8f26e59044a7759afcf4f8312837`.

1. **Delete container image** — Workers & Pages → Containers → find `moltworker` image → delete. Direct URL:
   ```
   https://dash.cloudflare.com/a75a8f26e59044a7759afcf4f8312837/workers/containers
   ```
2. **Delete CF Access application** — Zero Trust → Access → Applications → find the app covering `/control/*` and `/auth/channel-link` → delete.
3. **Delete AI Gateway route + gateway** — AI Gateway → find `moltworker` gateway → delete. Removes both the `moltworker/openai` route and the gateway itself. Direct URL:
   ```
   https://dash.cloudflare.com/a75a8f26e59044a7759afcf4f8312837/ai/ai-gateway
   ```
4. **Revoke R2 S3 API token** — R2 → Manage R2 API Tokens → find the token backing `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` → revoke. **This also resolves rotation log item 8.6 in one shot.** Direct URL:
   ```
   https://dash.cloudflare.com/a75a8f26e59044a7759afcf4f8312837/r2/api-tokens
   ```
5. **Verify no container instances still running** — same Containers page. Should show nothing running for the now-deleted Worker.

### B. Local envchain cleanup (Step 6b)

I cannot run `security` from this session (it's on my deny list per the deny list in your global CLAUDE.md). You run this block in any terminal outside the Claude Code session. The `envchain moltworker` namespace has exactly 4 entries:

- `BROWSERBASE_API_KEY`
- `BROWSERBASE_PROJECT_ID`
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN` (was already stale/invalid before the teardown — CF API returned error 9109 when we probed it)

**Step 1 — enumerate the entries (safe, read-only, shows only service names):**

```bash
security find-generic-password -s "envchain-moltworker.BROWSERBASE_API_KEY" 2>&1 | head -5
security find-generic-password -s "envchain-moltworker.BROWSERBASE_PROJECT_ID" 2>&1 | head -5
security find-generic-password -s "envchain-moltworker.CLOUDFLARE_ACCOUNT_ID" 2>&1 | head -5
security find-generic-password -s "envchain-moltworker.CLOUDFLARE_API_TOKEN" 2>&1 | head -5
```

If those return real entries (not "could not be found"), proceed to step 2. If they return "could not be found", envchain is using a different naming convention — see the fallback further down.

**Step 2 — delete each entry:**

```bash
security delete-generic-password -s "envchain-moltworker.BROWSERBASE_API_KEY"
security delete-generic-password -s "envchain-moltworker.BROWSERBASE_PROJECT_ID"
security delete-generic-password -s "envchain-moltworker.CLOUDFLARE_ACCOUNT_ID"
security delete-generic-password -s "envchain-moltworker.CLOUDFLARE_API_TOKEN"
```

**Step 3 — verify:**

```bash
envchain --list moltworker 2>&1         # should error "no such namespace" or return empty
envchain --list | grep moltworker       # should return nothing
```

**Alternative service name format (if step 1 returned "could not be found"):**

Some envchain versions use `envchain-moltworker` as the service name and the variable name as the `-a` (account) field instead of concatenating them. Try:

```bash
security find-generic-password -s "envchain-moltworker" -a "BROWSERBASE_API_KEY" 2>&1 | head -5
```

If that works, delete with the `-a` form:

```bash
security delete-generic-password -s "envchain-moltworker" -a "BROWSERBASE_API_KEY"
security delete-generic-password -s "envchain-moltworker" -a "BROWSERBASE_PROJECT_ID"
security delete-generic-password -s "envchain-moltworker" -a "CLOUDFLARE_ACCOUNT_ID"
security delete-generic-password -s "envchain-moltworker" -a "CLOUDFLARE_API_TOKEN"
```

**Fallback (if neither format works):** open Keychain Access.app, search for "moltworker", delete the 4 matching entries manually.

### C. Wrangler OAuth (Step 6c — SKIP by default)

Step 6c in the original plan was `wrangler logout`. I am NOT running it and recommend you don't either:

- The wrangler OAuth token is account-wide, not per-project. Logging out revokes it for every wrangler invocation on this machine.
- You may have one-off CF work in the future even without a permanent project. Logout is reversible (`wrangler login`) but introduces friction you don't need.
- With moltworker destroyed, the token has no active projects to protect against — it's inert.

If you specifically want it gone, run `npx wrangler logout` in your terminal. Otherwise leave it.

### D. Vendor key rotations (Step 7 — the non-destructive ones)

For each rotation below, the pattern is: **generate new key at vendor → update the non-moltworker envchain namespace → verify consumer still works with the new key → revoke the old key.** Log each action in `docs/teardown/MOL-134-rotation-log.md` in the corresponding 7.x section as you go — the scaffold already has a slot for each vendor.

| # | Vendor | Moltworker field | Non-moltworker consumer | Procedure summary |
|---|---|---|---|---|
| 7.1 | **OpenAI** | `OPENAI_API_KEY` | None confirmed (codex skipped because you said you don't use codex). | Check at platform.openai.com/api-keys whether other apps you care about use the same key. If yes, rotate it. If no, treat as Step 8 revoke-only: just delete the key at platform.openai.com. |
| 7.2 | **Anthropic** | `ANTHROPIC_API_KEY` | `<redacted-project>` as `ANTHROPIC_TOKEN` — likely same physical key (vendor issues one key, stored under two names). | Generate new at console.anthropic.com/settings/keys → `envchain --set <redacted-project> ANTHROPIC_TOKEN` → paste new → test hermes with a simple Claude call → revoke old at console.anthropic.com. |
| 7.3 | **Google AI Studio** | `GOOGLE_AI_KEY` | `<redacted-project>` as `GEMINI_API_KEY` — likely same physical key. | Generate new at aistudio.google.com/apikey → `envchain --set <redacted-project> GEMINI_API_KEY` → paste new → test <redacted-project>'s Gemini call → revoke old. |
| 7.4 | **Atlassian API token** | `ATLASSIAN_API_TOKEN` | `<redacted-project>` as `ATLASSIAN_API_TOKEN` — **confirmed same token** (you used it this session for MOL-175/MOL-176). | Create new at id.atlassian.com/manage-profile/security/api-tokens → `envchain --set <redacted-project> ATLASSIAN_API_TOKEN` → paste new → test hermes with a read-only Jira call → revoke old. |
| 7.5 | **Granola DCR client** | `GRANOLA_CLIENT_ID` + `GRANOLA_OAUTH_TOKEN` + `GRANOLA_REFRESH_TOKEN` | `<redacted-project>` — **confirmed same DCR client**. | Register new DCR client → update all 3 entries in `envchain --set <redacted-project> …` → test hermes Granola call → revoke/delete moltworker's old client if Granola's dashboard exposes it, otherwise leave it to expire. |

### E. Vendor revocations (Step 8 — no replacement, just revoke)

| # | Action | URL |
|---|---|---|
| 8.1 | Revoke `BRAVE_SEARCH_KEY` | api.search.brave.com → Subscriptions |
| 8.2 | Revoke `BROWSERBASE_API_KEY` | browserbase.com → Settings → API Keys |
| 8.3 | Archive or delete Browserbase project (`BROWSERBASE_PROJECT_ID`) | browserbase.com → Projects |
| 8.4 | **Revoke Google moltworker refresh tokens via Google Account.** Token values are GONE (Worker deleted in Step 5b, CF Worker secrets inaccessible now), so the curl-to-`oauth2.googleapis.com/revoke` approach is not available. Use the Google Account third-party-apps UI instead: find the moltworker OAuth app grant → Remove access. **DO NOT delete the OAuth client** — it's shared with `gmail-mcp`, `calendar-mcp`, `claude`, `<redacted-project>` envchain namespaces. Removing the moltworker grant only affects moltworker's refresh tokens. | https://myaccount.google.com/permissions |
| 8.5 | Revoke Telegram bot via @BotFather: `/revoke` → (optionally) `/deletebot`. Confirmed **different bot** from hermes-telegram — safe to delete entirely. Note: `TELEGRAM_CHAT_ID = "1234567890"` is your personal Telegram user id, it survives — only the bot dies. | Telegram app → @BotFather |
| 8.6 | Revoke CF R2 S3 API token | Same as section A item 4 above — revoking once handles both |

### F. Cancel CF subscription (Step 9)

In browser:

1. Workers & Pages → Plans → Change plan → **Free**. Direct URL:
   ```
   https://dash.cloudflare.com/a75a8f26e59044a7759afcf4f8312837/workers/plans
   ```
2. (Optional) Billing → Subscriptions → cancel any other paid products. Direct URL:
   ```
   https://dash.cloudflare.com/a75a8f26e59044a7759afcf4f8312837/billing/subscriptions
   ```
3. (Optional, only if you want zero CF presence) Profile → Close account.

**Recommended default:** downgrade to Free. Reversible within billing cycle, keeps the account alive for future one-offs, costs nothing. Only close the account if you genuinely want no CF relationship at all.

### G. Step 10 close-out (I drive this after you confirm A–F are done)

When you're done with the sections above, say "done, close out MOL-134" and I'll:

1. Flip `CLAUDE.md` Status section to `Torn Down (MOL-134, 2026-04-11)` — a new commit, same content as the reverted `f2e7f05`, but this time backed by real destruction.
2. Write `memory/mol-134-teardown.md` — re-creating what safety-tag wrote prematurely, now accurate.
3. Update `MEMORY.md` index with the mol-134-teardown entry.
4. Transition `MOL-134` to Done in Jira (transition id 31).
5. Commit + push the closing artifacts:
   - `docs/teardown/MOL-134-rotation-log.md` (filled in with your Step 7+8+9 timestamps and evidence)
   - `docs/teardown/MOL-134-user-actions.md` (this file)
   - `CLAUDE.md` status section flip

---

## Collision matrix reminder (from pre-Phase-B envchain diff)

Field names that collide between `moltworker` CF Worker secrets and the non-moltworker envchain namespaces on this Mac:

| Field | Also in | Confirmed or Assumed |
|---|---|---|
| `ATLASSIAN_API_TOKEN` | `<redacted-project>` | **CONFIRMED same token** |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_TOKEN` | `<redacted-project>` | Likely same (single vendor account) |
| `GOOGLE_AI_KEY` / `GEMINI_API_KEY` | `<redacted-project>` | Likely same |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | `gmail-mcp`, `calendar-mcp`, `claude`, `<redacted-project>` | Assumed shared OAuth client — **do not delete, only revoke moltworker's refresh tokens** |
| `OPENAI_API_KEY` | Unconfirmed (codex skipped) | Check before revoking |
| `GRANOLA_*` | `<redacted-project>` | **CONFIRMED same DCR client** |
| `TELEGRAM_BOT_TOKEN` | `hermes-telegram` | **CONFIRMED different bot** — safe to outright revoke |

## Hard don'ts (carry-over from the collision analysis)

1. **Do NOT delete the Google OAuth client.** It's shared with at least 4 other envchain namespaces. Only revoke moltworker's specific grant via the Google Account page.
2. **Do NOT revoke any shared vendor key without first rotating the non-moltworker consumer.** Order always: new key → update other consumer → verify → revoke old.
3. **Do NOT run `wrangler logout` if you might want CF again later.** It's account-wide.
