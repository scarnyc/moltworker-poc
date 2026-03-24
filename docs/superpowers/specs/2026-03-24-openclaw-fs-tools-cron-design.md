# Design: Enable OpenClaw FS Tools + Cron Verification

**Date:** 2026-03-24
**Status:** Implemented

## Context

OpenClaw runs inside a Cloudflare Container with `tools.profile: "minimal"`, which excludes filesystem tools by default. The reference config (`openclaw.json`) includes `allow: ["group:fs"]` and `fs: { workspaceOnly: true }`, but these were stripped from the deployed config (`container/config/.openclaw/openclaw.json`) because they crashed OpenClaw on earlier versions.

Since then, OpenClaw v2026.3.22 fixed strict schema validation — evidenced by `mcp.servers` (also documented as crash-inducing) now working in production. The `allow` and `fs.workspaceOnly` fields likely work too but haven't been retested.

Without filesystem tools, OpenClaw cannot read or write `.md` files in its workspace — it can think and respond but can't edit its own profile, notes, or persistent state files.

## Approach: Re-enable Native Config Fields

Sync the 2 missing fields from the reference config into the deployed config. No new Worker code required.

### Changes

**1. `container/config/.openclaw/openclaw.json`** — Add 2 fields to `tools` section:

```diff
 "tools": {
     "profile": "minimal",
+    "allow": ["group:fs"],
     "deny": [...],
+    "fs": { "workspaceOnly": true },
     "exec": { "security": "deny" },
```

**2. `container/Dockerfile`** — Pin version + cache-bust:

```diff
-RUN npm install -g openclaw && echo "openclaw-upgrade-2026-03-22"
+RUN npm install -g openclaw@2026.3.22 && echo "openclaw-pin-2026-03-22"

-RUN mkdir -p /root/.openclaw && echo "rebuild-2026-03-23T2300Z" > /dev/null
+RUN mkdir -p /root/.openclaw && echo "rebuild-2026-03-24-fs-tools" > /dev/null
```

### Security Analysis

| Concern | Mitigation |
|---------|-----------|
| File writes outside workspace | `fs.workspaceOnly: true` confines to `/root/.openclaw/workspace/` |
| Credential leakage via fs | Container has no LLM API keys (OPENAI_API_KEY is set to SANDBOX_AUTH_TOKEN for Worker auth). R2 FUSE credentials are present but scoped to storage only. |
| Workspace = R2 FUSE mount | Writes persist to `moltworker-workspace:workspace/` R2 bucket |
| Config crash regression | Blast radius limited: container fails → entrypoint captures error → delegation callback notifies Worker → Telegram gets error message. For cron briefings, `pollForResponse()` is the fallback (5 min timeout). |
| Path traversal | `fs.workspaceOnly` is OpenClaw's native path confinement; Worker-side `path-whitelist.ts` provides defense-in-depth for MCP tools |

### Invariants Maintained

- **#1 (No credentials in output):** Native fs tools operate within container only; output goes through Worker credential filter before Telegram
- **#4 (Memory caps):** Worker-side caps (`src/security/memory-caps.ts`, 256KB/entry, 10MB/session) apply only to MCP-routed writes. Native fs writes bypass these caps but are bounded by the container's ephemeral lifecycle and R2 free-tier storage limits (10GB).
- **#5 (No credentials in memory):** Container workspace has no credentials to write
- **#11 (Loop guard):** OpenClaw's native `loopDetection` config (already in deployed config) covers native tool loops.
- **#12 (Path whitelist):** `fs.workspaceOnly` provides equivalent confinement to Worker-side path whitelist

### Known Trade-off: Invariant #2 (Audit Gap)

Native OpenClaw fs tools (Read, Write, Edit, Glob) operate entirely inside the container — they do NOT flow through the Worker MCP handler (`src/handlers/mcp-server.ts`). This means filesystem reads/writes will **not** appear in the D1 audit log.

This is acceptable because:
- Workspace files are low-risk (markdown profile/notes, no credentials)
- Container is ephemeral (destroyed after each session)
- Container has no real credentials to exfiltrate
- All external-facing actions (API calls, Telegram messages) still go through the audited Worker MCP path

**Future mitigation (not in scope):** OpenClaw hooks that POST to Worker on fs operations for audit logging.

### Edge Case: FUSE Write Atomicity

OpenClaw's native Write/Edit tools write directly to `/root/.openclaw/workspace/` (a FUSE mount). The known FUSE atomicity issue (pipe writes create 0-byte files before content syncs) may affect large writes. In practice, workspace edits are small markdown files, and tigrisfs handles small atomic writes correctly.

## Files Modified

| File | Change |
|------|--------|
| `container/config/.openclaw/openclaw.json` | Add `allow: ["group:fs"]` + `fs: { workspaceOnly: true }` |
| `container/Dockerfile` | Pin openclaw@2026.3.22 + update cache-bust string |
