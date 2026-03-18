#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# OpenClaw Container Entrypoint
#
# Three modes:
# 1. Prompt mode  — /root/.sessions/current/prompt.md exists → run briefing
# 2. Gateway mode — OPENCLAW_MODE=gateway → run interactive server
# 3. Fallback     — sleep infinity (Worker-driven mode, backward compat)
# ---------------------------------------------------------------------------

echo "OpenClaw container starting..."
echo "  SESSION_ID:    ${SESSION_ID:-unset}"
echo "  OPENCLAW_HOME: ${OPENCLAW_HOME:-/root/.openclaw}"
echo "  Skills mount:  /root/skills"
echo "  Sessions mount: /root/.sessions"

# Validate required env vars for OpenClaw-driven modes
MISSING=""
for var in OPENAI_BASE_URL MCP_SERVER_URL SANDBOX_AUTH_TOKEN OPENAI_API_KEY; do
    if [ -z "${!var:-}" ]; then
        MISSING="${MISSING} ${var}"
    fi
done

if [ -n "$MISSING" ]; then
    echo "WARNING: Missing env vars:${MISSING}"
    echo "Falling back to Worker-driven mode (sleep infinity)"
    sleep infinity
fi

PROMPT_FILE="/root/.sessions/current/prompt.md"
RESPONSE_FILE="/root/.sessions/current/response.md"

# Mode 1: Prompt file exists — run non-interactive briefing
if [ -f "$PROMPT_FILE" ]; then
    echo "Found prompt at ${PROMPT_FILE} — running OpenClaw briefing..."
    openclaw --print --prompt-file "$PROMPT_FILE" > "$RESPONSE_FILE" 2>&1 || {
        echo "OpenClaw exited with code $?"
        echo "ERROR: OpenClaw failed (exit code $?)" >> "$RESPONSE_FILE"
    }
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
