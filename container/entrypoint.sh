#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# Equip Architecture: Worker-driven container
#
# This container is an offline sandbox. The Worker drives the agent loop
# and runs commands via container.exec(). No HTTP calls, no credentials,
# no proxy config needed.
# ---------------------------------------------------------------------------

echo "OpenClaw sandbox container starting..."
echo "  SESSION_ID:    ${SESSION_ID:-unset}"
echo "  OPENCLAW_HOME: ${OPENCLAW_HOME:-/root/.openclaw}"
echo "  Skills mount:  /root/skills"
echo "  Sessions mount: /root/.sessions"

# Keep container alive for Worker-driven commands.
# The Worker calls container.exec() to run shell commands and reads output.
echo "Container ready — waiting for Worker commands..."
sleep infinity
