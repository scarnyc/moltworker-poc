FROM node:24-bookworm

# System dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip bash curl \
    && rm -rf /var/lib/apt/lists/*

# OpenClaw (skill framework + shell environment)
RUN npm install -g openclaw

# OpenClaw environment
ENV OPENCLAW_HOME=/root/.openclaw
ENV OPENCLAW_STATE_DIR=/root/.openclaw

# Pre-configure OpenClaw (minimal — no proxy, no MCP, no LLM config)
RUN mkdir -p /root/.openclaw
COPY config/.openclaw/openclaw.json /root/.openclaw/openclaw.json

# Entrypoint keeps container alive for Worker-driven exec commands
COPY entrypoint.sh /root/entrypoint.sh
RUN chmod +x /root/entrypoint.sh

ENTRYPOINT ["/root/entrypoint.sh"]
