#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# Validate required environment variables
# ---------------------------------------------------------------------------
required_vars=(
  "OPENAI_BASE_URL"
  "MCP_SERVER_URL"
  "SANDBOX_AUTH_TOKEN"
  "OPENAI_API_KEY"
)

missing=()
for var in "${required_vars[@]}"; do
  if [ -z "${!var:-}" ]; then
    missing+=("$var")
  fi
done

if [ ${#missing[@]} -gt 0 ]; then
  echo "ERROR: Missing required env vars: ${missing[*]}" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Startup info — credentials always masked (Security Invariant #1)
# ---------------------------------------------------------------------------
echo "OpenClaw container starting..."
echo "  OPENAI_BASE_URL:    ${OPENAI_BASE_URL}"
echo "  MCP_SERVER_URL:     ${MCP_SERVER_URL}"
echo "  OPENAI_API_KEY:     [set]"
echo "  SANDBOX_AUTH_TOKEN: [set]"
echo "  OPENCLAW_HOME:      ${OPENCLAW_HOME:-/root/.openclaw}"

# ---------------------------------------------------------------------------
# Run mode: prompt file (non-interactive) or gateway server (wait for tasks)
# ---------------------------------------------------------------------------
PROMPT_FILE="/root/.sessions/current/prompt.md"
RESPONSE_FILE="/root/.sessions/current/response.md"

if [ -f "$PROMPT_FILE" ]; then
  echo "Prompt file found — running non-interactive mode"
  openclaw --print --prompt-file "$PROMPT_FILE" | tee "$RESPONSE_FILE"
  echo "Response written to $RESPONSE_FILE"
else
  echo "No prompt file — starting OpenClaw gateway server on port 3000"
  openclaw serve --port 3000 &
  OPENCLAW_PID=$!
  echo "OpenClaw gateway PID: $OPENCLAW_PID"

  # Wait for the background process; re-raise its exit code
  wait "$OPENCLAW_PID"
fi
