# Design: OpenClaw Git Access — Two-Layer Security Model

**Date:** 2026-03-26
**Status:** Approved
**Backlog item:** `docs/BACKLOG.md` line 25 — "Provide OC with git access"

## Context

OpenClaw (Achilles) currently has zero git capabilities — git isn't installed in the container, no git tools exist in either the local MCP server or the Worker MCP server. The rationale for adding git access is **safety, not convenience**: git makes OC more auditable (clean diffs), more reversible (local commits as undo points), and more repo-aware (avoids editing generated files or mid-refactor code). Push access stays separately gated via the existing Worker-side code-delegation pattern.

## Tiered Access Model

Controlled by `GIT_ACCESS_TIER` env var set by Worker at container spawn:

| Tier | Container-local sub-commands | Worker MCP tools | Use case |
|------|------------------------------|------------------|----------|
| `none` | Tool hidden from agent | N/A | Normal assistant work |
| `read` | log, status, diff, show, blame, branch, remote, rev-parse, shortlog, ls-files, ls-tree, describe | `git_push` exists in Worker registry but OC has nothing to push (no add/commit) | Codebase awareness |
| `write` | read tier + init, add, commit, stash, tag, checkout (files only), restore | `git_push` usable — OC can prepare patches locally then push via Worker HITL | Reversible local edits + push via Worker |

**Always blocked at container** (any tier): push, pull, fetch, clone, reset, clean, rebase, merge, cherry-pick, config, credential

**Blocked flags** (any tier): `--exec`, `--upload-pack`, `--receive-pack`, `-c` (arbitrary config injection)

Default tier: `read` — OC gets read-only git by default.

## Architecture: Two-Layer Enforcement

### Why two layers?

Workers are stateless HTTP handlers — no filesystem, no git binary. All git CLI execution must happen in the container. The Worker's role is policy enforcement, credential injection, and audit — not filesystem operations.

Read/write git operations (log, diff, add, commit) are filesystem-local — routing them through the Worker adds ~100ms round-trip per call for zero security benefit. Both layers audit to D1.

### Layer 1: Container-local (`container_git` tool in local-tools.js)

A new MCP tool alongside the existing `container_shell`. Follows the same patterns: sub-command validation, path restriction, credential filtering, fire-and-forget audit to Worker.

```
container_git
├── GIT_ACCESS_TIER env var gating ("none" hides the tool entirely)
├── GIT_SUBCOMMAND_TIER map — each sub-command tagged with minimum tier
├── GIT_BLOCKED_COMMANDS set — always rejected regardless of tier
├── GIT_BLOCKED_FLAGS set — dangerous flags rejected in any arg position
├── GIT_ALLOWED_ROOTS — workspace + /tmp only (narrower than container_shell)
├── Special restrictions:
│   ├── checkout requires "--" separator (prevents branch switching)
│   ├── branch in read tier: blocks -d/-D/-m/-M mutation flags
│   └── remote in read tier: blocks add/remove/rename/set-url sub-sub-commands
├── Execution env hardening:
│   ├── GIT_TERMINAL_PROMPT=0 (no interactive credential prompts)
│   ├── GIT_CONFIG_NOSYSTEM=1 (no system config = no credential helpers)
│   └── Fixed author: OpenClaw <openclaw@container.local>
├── filterCredentials() on all output (13 patterns, KEEP IN SYNC)
└── sendAudit() with action "container_git" (distinct from "container_shell")
```

**tools/list visibility:** When `GIT_ACCESS_TIER=none`, the tool is not advertised in the MCP `tools/list` response. The agent doesn't see it and won't attempt to use it.

### Layer 2: Worker MCP (`git_push` tool in mcp-server.ts)

A new Worker MCP tool that evolves the existing `code-delegation.ts` HITL + GitHub API flow.

**Flow:**
1. OC prepares changes locally (git add, git commit in workspace)
2. OC writes patch/diff to R2 via FUSE
3. OC calls `git_push` Worker MCP tool with repo + branch + session reference
4. Worker reads diff from R2, validates (no credential patterns, size cap)
5. HITL confirmation via Telegram ("OC wants to push N files to repo X: +N -N")
6. Worker executes via GitHub Git Data API (create blob → tree → commit → update ref)
7. CODE_DEPLOY_KEY used by Worker — never in container (Invariant #8)
8. Audit log with diff summary

**Tool policy:**
```typescript
git_push: {
    approvalMode: "ask",
    owaspCategory: "code-execution",
    conditionalRules: [
        { field: "repo", pattern: "^https?://localhost", action: "deny" },
        { field: "branch", pattern: "^(main|master|production)$", action: "deny" },
    ],
}
```

**Skill integration:** `git_push` is NOT added to daily-briefing or comprehensive-update skills. It's only relevant for ad-hoc coding sessions.

### Why NOT the GitHub MCP server?

An external GitHub MCP server bypasses our entire security pipeline:
- No prompt injection scanning on args
- No credential filtering on responses
- No D1 audit chain
- No HITL gating
- No rate limiting or loop detection
- Can't enforce SSRF rules on clone URLs

Custom Worker MCP tools flow through the same `mcp-server.ts` handler governing all 30 tools.

### Why ALL network git is blocked at container layer

`push`, `pull`, `fetch`, `clone` are all blocked in `container_git`. Rationale:
- **push**: Credential exfiltration vector. Push via Worker only (GitHub API + CODE_DEPLOY_KEY).
- **pull/fetch**: Could pull attacker-controlled content into workspace. A compromised remote could inject malicious files.
- **clone**: Same risk as fetch for private repos. Public clone deferred — can be unblocked later by moving `clone` from `GIT_BLOCKED_COMMANDS` to `GIT_WRITE_COMMANDS` and adding URL validation.
- **config/credential**: Credential helper injection (e.g., `git config credential.helper store` writes credentials to plaintext file).

This decision is trivially reversible (one Set change + URL validation function).

## Security Invariant Maintenance

| # | Invariant | Container Layer | Worker Layer |
|---|-----------|----------------|-------------|
| 1 | No credentials in output | `filterCredentials()` on all git output | Credential filter on git_push response |
| 2 | All tool calls audited | POST to `/api/sandbox/audit` before execution | D1 audit chain (SHA-256) |
| 3 | Blocked tools enforced | Tiered allowlist + blocked set + blocked flags | tool-policy.ts: git_push=ask |
| 8 | No push creds in container | push always blocked; `GIT_TERMINAL_PROMPT=0`; `GIT_CONFIG_NOSYSTEM=1`; `config`/`credential` blocked; `-c` flag blocked | CODE_DEPLOY_KEY stays in Worker |
| 12 | Path whitelist | `GIT_ALLOWED_ROOTS`: workspace + /tmp only | N/A |

**Attack vectors mitigated:**

| Vector | Mitigation |
|--------|-----------|
| Credential helper injection via `git config` | `config` in GIT_BLOCKED_COMMANDS; `-c` flag in GIT_BLOCKED_FLAGS; `GIT_CONFIG_NOSYSTEM=1` |
| Arbitrary command execution via `--exec` | `--exec` in GIT_BLOCKED_FLAGS |
| Branch switching as code injection | `checkout` requires `--` separator (file-only) |
| Clone of attacker-controlled repo | `clone` in GIT_BLOCKED_COMMANDS |
| Credential prompt social engineering | `GIT_TERMINAL_PROMPT=0` |
| Data exfiltration via git push | `push` in GIT_BLOCKED_COMMANDS; push only via Worker GitHub API |
| Attacker-controlled content via fetch/pull | `fetch`/`pull` in GIT_BLOCKED_COMMANDS |

## Workspace Awareness Design

### TOOLS.md updates

1. **Local Tools table**: Add `container_git` row:
   > | `container_git` | Execute git commands (log, status, diff, add, commit, etc.) within allowed directories. Access tier controls which sub-commands are available. Push is never available locally — push goes through the Worker with HITL approval. |

2. **Worker MCP Write Tools table**: Add `git_push` row:
   > | `git_push` | Push local commits to a GitHub repo via the Worker's GitHub API integration. Requires HITL confirmation. |

3. **New section "Git Workflow"** after Quick Reference:
   - Available tiers and sub-commands
   - How push works (prepare locally → call git_push → Worker HITL → GitHub API)
   - What's blocked and why
   - How workspace git repo initializes at startup

4. **Quick Reference additions**:
   - "Check what changed" → `container_git diff`
   - "Create undo point" → `container_git add -A` + `container_git commit -m "checkpoint"`
   - "See commit history" → `container_git log --oneline`
   - "Push to GitHub" → `git_push` (Worker MCP, HITL-gated)

5. **Update totals**: 29 → 30 MCP tools

### SOUL.md updates

Add to "Security as Identity" section:
> **Git access is for safety, not autonomy.** I have local git to track my own changes — commits are undo points, diffs show exactly what I touched. But git push credentials never enter my container. If I need to push code, I call `git_push` through the Worker MCP, which gates it behind HITL confirmation and uses the Worker's deploy key. I can't clone, fetch, or pull — network git operations are blocked. This keeps me from pulling attacker-controlled content or exfiltrating data through git protocols.

### AGENTS.md updates

New section "Git Discipline" (after "Learn From Mistakes"):
> ### Git Discipline
>
> If your session has git access (check `GIT_ACCESS_TIER` at startup):
>
> - **Commit before risky edits.** Before modifying any file you didn't create this session, `git add -A && git commit -m "checkpoint before <description>"`. This gives you a clean rollback point.
> - **Check status first.** Run `git status` before modifying files to see what's already changed. Avoids double-editing or clobbering in-progress work.
> - **Use diffs for verification.** After completing a task, `git diff` to review your own changes. Catch mistakes before sending the response.
> - **Don't commit secrets.** The credential filter catches most patterns in git output, but don't deliberately stage files containing credentials.
> - **Push goes through the Worker.** You can't `git push` locally. If you need to push, call the `git_push` MCP tool — the Worker handles HITL confirmation and uses its own deploy key.

### BOOTSTRAP.md updates

Step 5 (Discover tools) addition:
> Check git access: if `GIT_ACCESS_TIER` is `read` or `write`, you have `container_git` available. Run `container_git status` to see if the workspace repo is initialized.

## Implementation: File Inventory

### Security & Policy (4 files)

| # | File | Change |
|---|------|--------|
| 1 | `src/security/tool-policy.ts` | Add `git_push: { approvalMode: "ask", owaspCategory: "code-execution", conditionalRules: [...] }` |
| 2 | `container/local-tools.js` | Add `container_git` tool (~150 lines): tier gating, sub-command validation, blocked flags, path validation, execution env hardening, credential filtering, audit |
| 3 | `src/security/network-policy.ts` | Verify exfil domain blocklist covers git:// protocol URLs (defense-in-depth) |
| 4 | `src/tools/git.ts` | New file: `git_push` tool (Zod schema, handler wrapping code-delegation.ts `executeGitPush()`) |

### Tool Registration & Config (5 files)

| # | File | Change |
|---|------|--------|
| 5 | `src/tools/register-all.ts` | Import + register `git_push` tool |
| 6 | `container/config/.openclaw/openclaw.json` | Add `GIT_ACCESS_TIER: "${GIT_ACCESS_TIER}"` to local MCP server env |
| 7 | `openclaw.json` (root) | Same as #6 (keep in sync) |
| 8 | `src/container/openclaw-container.ts` | Add `gitAccessTier?: "none" \| "read" \| "write"` to ContainerSpawnParams; add `GIT_ACCESS_TIER` to envVars (default: "read") |
| 9 | `container/Dockerfile` | Add `git` to apt-get; add cache-bust before COPY |

### Infrastructure (1 file)

| # | File | Change |
|---|------|--------|
| 10 | `container/entrypoint.sh` | After FUSE mount verification: if `GIT_ACCESS_TIER != "none"`, `git init -b main` in workspace, set user config, initial commit |

### Workspace Awareness (4 files)

| # | File | Change |
|---|------|--------|
| 11 | `workspace/TOOLS.md` | container_git in Local Tools; git_push in Write Tools; new "Git Workflow" section; Quick Reference additions; update tool count |
| 12 | `workspace/SOUL.md` | Git security identity paragraph in "Security as Identity" |
| 13 | `workspace/AGENTS.md` | "Git Discipline" section after "Learn From Mistakes" |
| 14 | `workspace/BOOTSTRAP.md` | Step 5 git discovery note |

### Tests (6 files)

| # | File | Change |
|---|------|--------|
| 15 | `test/unit/local-tools.test.ts` | ~40 tests: tier gating, blocked commands, blocked flags, arg validation, path restriction, checkout --, branch mutation flags, remote modification, workdir, protocol, credential filtering |
| 16 | `test/unit/git.test.ts` | New: git_push tool tests (schema validation, HITL flow, GitHub API mock, CODE_DEPLOY_KEY isolation) |
| 17 | `test/unit/openclaw-container.test.ts` | GIT_ACCESS_TIER env var passthrough + default tier |
| 18 | `test/unit/tool-policy.test.ts` | Update hardcoded tool count (29 → 30) |
| 19 | `test/unit/owasp-assessment.test.ts` | Update hardcoded tool count |
| 20 | `test/unit/browser-tools.test.ts` | Update hardcoded tool count |

### Documentation (1 file)

| # | File | Change |
|---|------|--------|
| 21 | `CLAUDE.md` | Document container_git, GIT_ACCESS_TIER env var, KEEP IN SYNC note for git validation, tool count update notes |

## Verification Plan

1. `pnpm test` — all existing 1199+ tests pass + ~50 new git tests
2. `pnpm typecheck` — no type errors from ContainerSpawnParams change
3. `pnpm lint` — biome clean
4. Build Docker image locally: `docker build -t moltworker-test container/` → verify `git --version`
5. Deploy to staging → send Telegram message → verify `container_git` appears in `tools/list` response
6. From OC session: `container_git status`, `container_git log` work
7. From OC session: `container_git push` is blocked with clear error
8. From OC session: `container_git config` is blocked
9. Verify `git_push` Worker MCP tool appears in tool registry
10. Verify tool-policy.ts count tests pass (30 tools)
11. Verify workspace TOOLS.md is accurate (upload to R2 after edit)

## Risks

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|-----------|
| FUSE + `.git` performance | Medium | Low (small workspace, <100 files) | Monitor; fallback to /tmp if needed |
| `.git` persists in R2 across sessions | Medium | Low (acceptable for change tracking) | Add cleanup to session teardown if needed |
| git binary adds ~20MB to image | Certain | Low | Acceptable; `basic` instance has 4GB disk |
| GitHub API integration not yet implemented | Certain | Medium | git_push will throw until implemented — existing behavior from code-delegation.ts |
| Test count hardcoding in 3 files | Certain | Low | Update all three atomically |

## Design Decisions

| Decision | Resolution | Rationale |
|----------|-----------|-----------|
| New tool vs container_shell expansion | New `container_git` tool | Audit separation, validation model mismatch, tier gating |
| GitHub MCP vs custom | Custom Worker MCP tools | Bypass-proof security pipeline |
| Push architecture | Evolve code-delegation.ts | Reuses existing HITL + GitHub API pattern |
| Network git (clone/fetch/pull) | Blocked at container, reversible later | Zero network git from container = simplest security posture |
| Default access tier | `read` | Safe default — OC can inspect but not modify |
| Git repo location | `/root/.openclaw/workspace/` (FUSE) | Where OC's files live; .git persists via R2 |
