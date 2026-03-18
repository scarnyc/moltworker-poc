FROM node:24-bookworm

# System dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip bash curl \
    && rm -rf /var/lib/apt/lists/*

# OpenClaw (agent CLI) — runs the agent loop
RUN npm install -g openclaw

# Google Workspace CLI (read-only Google operations via bash)
RUN npm install -g @googleworkspace/cli

# OpenClaw environment
ENV OPENCLAW_HOME=/root/.openclaw
ENV OPENCLAW_STATE_DIR=/root/.openclaw

# Pre-configure OpenClaw: MCP -> Worker, LLM -> AI Gateway
RUN mkdir -p /root/.openclaw
COPY config/.openclaw/openclaw.json /root/.openclaw/openclaw.json

# Entrypoint validates env and starts OpenClaw
COPY entrypoint.sh /root/entrypoint.sh
RUN chmod +x /root/entrypoint.sh

ENTRYPOINT ["/root/entrypoint.sh"]
