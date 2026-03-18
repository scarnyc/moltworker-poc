#!/bin/bash
set -euo pipefail

# Claude Code uses OPENAI_BASE_URL -> Worker LLM proxy -> AI Gateway
# No direct API keys in this container

# Validate required environment variables
required_vars=(
  "OPENAI_BASE_URL"
  "SANDBOX_AUTH_TOKEN"
  "SESSION_ID"
)

for var in "${required_vars[@]}"; do
  if [ -z "${!var:-}" ]; then
    echo "ERROR: Required env var $var is not set" >&2
    exit 1
  fi
done

echo "Code Container starting. Session: ${SESSION_ID}"
if [ "${DEBUG:-}" = "true" ]; then
  echo "  OPENAI_BASE_URL: ${OPENAI_BASE_URL}"
else
  echo "  OPENAI_BASE_URL: [configured]"
fi

# Wait for task file (written by Worker to R2_WORKSPACE mount)
echo "Waiting for task file at /root/workspace/.task/prompt.md ..."
while [ ! -f /root/workspace/.task/prompt.md ]; do
  sleep 1
done

echo "Task file found. Running Claude Code..."

# Run Claude Code with the task
cd /root/workspace
claude --headless --print "$(cat /root/workspace/.task/prompt.md)" \
  > /root/workspace/.task/result.md 2>&1 || {
  echo "error" > /root/workspace/.task/status
  exit 1
}

# Signal completion
echo "done" > /root/workspace/.task/status
echo "Claude Code completed successfully."
