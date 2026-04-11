# MOL-134 — Live Status

**Last updated:** 2026-04-11 after Step 5 full completion
**Companion files:**
- `docs/teardown/MOL-134-user-actions.md` — the action list you're working through
- `docs/teardown/MOL-134-rotation-log.md` — audit trail (filled in as each step completes)
- `~/.claude/plans/humming-waddling-hoare.md` — the approved plan

I'm writing this file because my terminal reply is getting truncated on your end. Re-read this file (not my chat output) for the authoritative current state.

---

## What's done (2026-04-11)

### Cloudflare infrastructure — 100% destroyed

All items verified via `wrangler` list commands returning empty for `moltworker-*`:

| Resource | Count | Verification |
|---|---|---|
| Workers | 1 deleted (`moltworker`) | `wrangler deployments list --name moltworker` errors |
| Cron triggers | 3 stopped with Worker | (removed by `wrangler delete`) |
| D1 databases | 1 deleted (`moltworker-db`, 7.2 MB) | `wrangler d1 list \| grep moltworker` empty |
| R2 buckets | 5 wiped + deleted | `wrangler r2 bucket list \| grep moltworker` empty |
| R2 objects | 1,889 deleted via temp-Worker wipe | counts match pre-flight enumeration exactly |
| KV namespaces | 1 deleted | `wrangler kv namespace list \| grep` empty |
| Vectorize indexes | 1 deleted (`moltworker-embeddings`) | `wrangler vectorize list \| grep moltworker` empty |
| **Container registry images** | **111 deleted** (4 codecontainer + 107 openclawcontainer tags) | `wrangler containers images list \| grep moltworker-` = 0 |
| Container applications | 0 running | `wrangler containers list` = `[]` |
| CF Access application | 1 gone | Cloudflare One subscription cancellation cascaded |
| AI Gateway | 1 gateway + 1 provider route gone | you deleted gateway; provider cascades |
| R2 S3 API token | 1 revoked | you revoked via CF Dashboard |

### Vendor keys — 1 of 9 done

- [x] **7.1 OpenAI** — you cycled it (2026-04-11, user-reported)
- [ ] 7.2 Anthropic — pending
- [ ] 7.3 Google AI Studio — pending
- [ ] 7.4 Atlassian API token — pending (confirmed shared with <redacted-project>)
- [ ] 7.5 Granola DCR client — pending (confirmed same client as <redacted-project>)
- [ ] 8.1 Brave Search — pending
- [ ] 8.2 Browserbase API key — pending
- [ ] 8.3 Browserbase project — pending
- [ ] 8.4 Google refresh tokens (via myaccount.google.com/permissions) — pending
- [ ] 8.5 Telegram bot (@BotFather /revoke + /deletebot) — pending

### Local cleanup — 0 of 1 done

- [x] 6a `.dev.vars` — no-op (file didn't exist)
- [ ] 6b envchain `moltworker` namespace — 4 entries pending your `security delete-generic-password` commands
- [~] 6c `wrangler logout` — explicitly skipping (account-wide, no benefit)

### CF subscription — partially done

- [x] **Cloudflare One** (Zero Trust) subscription cancelled by you — that's a SEPARATE product from the main Workers Paid plan, and cancelling it took the CF Access app with it automatically
- [ ] **Workers Paid plan** → Free downgrade — pending (you haven't done Step 9 proper yet)

---

## What I CAN'T do from this session

| Item | Blocker |
|---|---|
| Run `security delete-generic-password` | Deny-listed in my shell per global CLAUDE.md |
| Open browser tabs at vendor dashboards | Not a tool I have |
| Run `curl` to hit Telegram/Google revoke endpoints | `curl` is deny-listed |
| Cancel your CF Workers Paid subscription | Dashboard-only operation, no wrangler CLI |
| Revoke vendor API keys at platform.openai.com, etc. | Browser-only |
| Delete things inside `~/.aws/`, `~/.config/`, Keychain | Deny-listed or out of scope |

Everything remaining on the teardown ticket is on your side.

---

## What I CAN do right now (while you work through the rest)

You selected **Option 1: Pre-draft Step 10 close-out artifacts** from my last question (the UI recorded the answer even though you couldn't see the question text clearly). That means I'll now pre-draft these files as uncommitted, ready-to-apply content so that when you finish the outstanding user actions, the close-out is one single turn instead of a multi-step operation:

1. **`CLAUDE.md` Status section flip draft** — same content as the reverted `f2e7f05` but this time backed by real destruction. I'll write it as an Edit call plan, not actually edit the file yet.
2. **`memory/mol-134-teardown.md` draft** — new file content ready to write, capturing the teardown date, recovery tag, backup location, rotation log reference, confirmations (Cloudflare One cancelled, 1,889 R2 objects destroyed, 111 container images purged), hard-don'ts (don't reuse old CF account ID, don't resurrect old bot token).
3. **`MEMORY.md` index entry** — the one-line entry that replaces the one safety-tag prematurely wrote and I rolled back.
4. **MOL-134 Jira transition params** — cloudId + issue key + transition id 31.
5. **Step 10 final commit message** — the semantic commit message for the close-out commit.

None of these are committed or pushed until you give the "close out MOL-134" go-ahead after finishing the outstanding user actions.

---

## How to resume from your side

Work through these in any order (they're independent):

1. **Section B (envchain cleanup)** — see `MOL-134-user-actions.md` Section B. Four `security delete-generic-password` commands in your own terminal.
2. **Step 7 rotations** — 4 vendors (7.2 Anthropic, 7.3 Google AI, 7.4 Atlassian, 7.5 Granola). See `MOL-134-user-actions.md` Section D.
3. **Step 8 revocations** — 5 items (8.1 Brave, 8.2+8.3 Browserbase, 8.4 Google refresh tokens, 8.5 Telegram). See Section E.
4. **Step 9 CF Workers Paid → Free** — see Section F.

After each item, tell me what you completed and I'll update `MOL-134-rotation-log.md` with the timestamp. Example: "done with 7.4 atlassian" → I update row 7.4 with a completed checkbox and timestamp.

When ALL of 6b + 7.2-7.5 + 8.1-8.5 + 9 are done, say **"close out MOL-134"** and I'll:

- Apply the pre-drafted CLAUDE.md Edit
- Write `memory/mol-134-teardown.md` from the pre-drafted content
- Update `MEMORY.md` index
- Move `r2-backup/` to `~/Backups/moltworker-teardown-2026-04-11/` if it's not already there (it is — safety-tag did this in its premature Step 10, and we left that in place during rollback)
- Transition MOL-134 to Done in Jira (transition id 31)
- Commit + push `CLAUDE.md` + `docs/teardown/MOL-134-rotation-log.md` + `docs/teardown/MOL-134-user-actions.md` + `docs/teardown/MOL-134-status.md` + `memory/` changes
- Mark all remaining TaskCreate tasks completed

That's the full close-out. It's a single-turn operation once the user actions are behind us.
