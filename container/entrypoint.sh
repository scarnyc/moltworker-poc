#!/bin/bash
set -euo pipefail

# Validate required environment variables
required_vars=(
  "OPENAI_BASE_URL"
  "MCP_SERVER_URL"
  "SANDBOX_AUTH_TOKEN"
)

for var in "${required_vars[@]}"; do
  if [ -z "${!var:-}" ]; then
    echo "ERROR: Required env var $var is not set" >&2
    exit 1
  fi
done

echo "Environment validated. Starting OpenClaw agent..."
if [ "${DEBUG:-}" = "true" ]; then
  echo "  OPENAI_BASE_URL: ${OPENAI_BASE_URL}"
  echo "  MCP_SERVER_URL: ${MCP_SERVER_URL}"
else
  echo "  OPENAI_BASE_URL: [configured]"
  echo "  MCP_SERVER_URL: [configured]"
fi
echo "  GOOGLE_WORKSPACE_CLI_TOKEN: ${GOOGLE_WORKSPACE_CLI_TOKEN:+set (hidden)}"

# If a skill/prompt was passed, run it; otherwise interactive
if [ -f "/root/.sessions/current/prompt.md" ]; then
  exec openclaw --model gpt-4.5 --prompt-file /root/.sessions/current/prompt.md
else
  exec openclaw --model gpt-4.5
fi
