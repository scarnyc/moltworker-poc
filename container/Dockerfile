FROM node:20-alpine

# System dependencies
RUN apk add --no-cache python3 py3-pip bash curl

# OpenClaw (agent CLI) — runs the agent loop with GPT 4.5
RUN npm install -g openclaw

# Google Workspace CLI (read-only Google operations via bash)
RUN npm install -g @googleworkspace/cli

# Playwright CLI (token-efficient browser automation for web research)
RUN npm install -g @anthropic-ai/playwright-cli

# Pre-configure OpenClaw: MCP -> Worker, LLM -> AI Gateway
RUN mkdir -p /root/.openclaw
COPY config/.openclaw/settings.json /root/.openclaw/settings.json

# Entrypoint validates env and starts OpenClaw
COPY entrypoint.sh /root/entrypoint.sh
RUN chmod +x /root/entrypoint.sh

ENTRYPOINT ["/root/entrypoint.sh"]
