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

echo "OpenClaw container starting..."
echo "  SESSION_ID:    ${SESSION_ID:-unset}"
echo "  OPENCLAW_HOME: ${OPENCLAW_HOME:-/root/.openclaw}"
echo "  Skills mount:  /root/skills"
echo "  Sessions mount: /root/.sessions"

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
