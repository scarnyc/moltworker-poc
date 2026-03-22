#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# OpenClaw Container Entrypoint
#
# Three modes:
# 1. Prompt mode  — prompt file exists → run briefing
# 2. Gateway mode — OPENCLAW_MODE=gateway → run interactive server
# 3. Fallback     — sleep infinity (Worker-driven mode, backward compat)
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Health check server — the @cloudflare/containers Container class health-checks
# a TCP port after start(). Without a listener, it retries for 8s then throws
# "there is no container instance that can be provided to this durable object".
# This lightweight Node server satisfies the health check on the fallback port (33).
# ---------------------------------------------------------------------------
node -e "require('http').createServer((q,s)=>{s.writeHead(200);s.end('ok')}).listen(33)" &
HEALTH_PID=$!

echo "OpenClaw container starting..."
echo "  SESSION_ID:    ${SESSION_ID:-unset}"
echo "  OPENCLAW_HOME: ${OPENCLAW_HOME:-/root/.openclaw}"
echo "  Skills mount:  /root/skills"
echo "  Sessions mount: /root/.sessions"

# ---------------------------------------------------------------------------
# R2 FUSE mounts — backed by Cloudflare R2 via tigrisfs (S3-compatible)
# ---------------------------------------------------------------------------
if [ -n "${CF_ACCOUNT_ID:-}" ] && [ -n "${AWS_ACCESS_KEY_ID:-}" ]; then
    R2_ENDPOINT="https://${CF_ACCOUNT_ID}.r2.cloudflarestorage.com"

    # Mount skills (read-only)
    mkdir -p /root/skills
    tigrisfs --endpoint "$R2_ENDPOINT" -o ro -f moltworker-skills /root/skills &
    SKILLS_PID=$!

    # Mount sessions (read-write)
    mkdir -p /root/.sessions
    tigrisfs --endpoint "$R2_ENDPOINT" -f moltworker-sessions /root/.sessions &
    SESSIONS_PID=$!

    # Mount OpenClaw workspace (read-write) — persona + memory persistence
    mkdir -p /root/.openclaw/workspace
    tigrisfs --endpoint "$R2_ENDPOINT" --prefix workspace/ -f moltworker-storage /root/.openclaw/workspace &
    WORKSPACE_PID=$!

    sleep 3  # Empirical delay for tigrisfs FUSE init; verification below checks results

    # Verify tigrisfs processes are still alive
    for pid_var in SKILLS_PID SESSIONS_PID WORKSPACE_PID; do
        pid=${!pid_var}
        if ! kill -0 "$pid" 2>/dev/null; then
            echo "  ERROR tigrisfs process ${pid_var} (PID ${pid}) exited prematurely" >&2
        fi
    done

    # Verify mounts — sessions is required for prompt/response I/O
    for mnt in /root/skills /root/.sessions /root/.openclaw/workspace; do
        if mountpoint -q "$mnt" 2>/dev/null; then
            echo "  OK Mounted: $mnt"
        else
            echo "  ERROR Mount failed: $mnt" >&2
        fi
    done

    # Sessions mount is critical — container cannot function without it
    if ! mountpoint -q /root/.sessions 2>/dev/null; then
        echo "FATAL: R2 sessions mount failed — container cannot read/write session data" >&2
        mkdir -p "/root/.sessions/sessions/${SESSION_ID:-unknown}/current"
        echo "ERROR: R2 FUSE mount failed for /root/.sessions" > "/root/.sessions/sessions/${SESSION_ID:-unknown}/current/response.md" 2>/dev/null || true
        sleep infinity
    fi
else
    echo "  SKIP R2 FUSE mounts (CF_ACCOUNT_ID or AWS_ACCESS_KEY_ID not set)"
fi

# Session-scoped paths — R2 key maps to container path via mount at /root/.sessions
SESSION_DIR="/root/.sessions/sessions/${SESSION_ID:-unknown}/current"
PROMPT_FILE="${SESSION_DIR}/prompt.md"
RESPONSE_FILE="${SESSION_DIR}/response.md"

# Validate required env vars for OpenClaw-driven modes
MISSING=""
for var in OPENAI_BASE_URL MCP_SERVER_URL SANDBOX_AUTH_TOKEN OPENAI_API_KEY; do
    if [ -z "${!var:-}" ]; then
        MISSING="${MISSING} ${var}"
    fi
done

if [ -n "$MISSING" ]; then
    echo "FATAL: Missing required env vars:${MISSING}" >&2
    mkdir -p "${SESSION_DIR}"
    echo "ERROR: Container misconfigured — missing env vars:${MISSING}" > "$RESPONSE_FILE"
    sleep infinity
fi

# Mode 1: Prompt file exists — run non-interactive briefing
if [ -f "$PROMPT_FILE" ]; then
    echo "Found prompt at ${PROMPT_FILE} — running OpenClaw briefing..."
    if ! openclaw --print --prompt-file "$PROMPT_FILE" > "$RESPONSE_FILE" 2>&1; then
        exit_code=$?
        echo "OpenClaw exited with code ${exit_code}"
        echo "ERROR: OpenClaw failed (exit code ${exit_code})" >> "$RESPONSE_FILE"
    fi
    echo "Briefing complete — response written to ${RESPONSE_FILE}"
    sleep infinity
fi

# Mode 2: Gateway mode — run OpenClaw as interactive server
if [ "${OPENCLAW_MODE:-}" = "gateway" ]; then
    echo "Starting OpenClaw in gateway mode on port 3000..."
    exec openclaw serve --port 3000
fi

# Mode 3: Fallback — Worker-driven mode
echo "No prompt file found, not in gateway mode."
echo "Container ready — waiting for Worker commands..."
sleep infinity
