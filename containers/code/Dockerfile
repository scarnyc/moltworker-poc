FROM node:20-alpine

# System dependencies for development and S3 API access
RUN apk add --no-cache git python3 py3-pip bash curl jq

# Claude Code CLI (agent for coding tasks)
# Pin version for reproducible builds
RUN npm install -g @anthropic-ai/claude-code@2.1.89

# Create workspace and config directories
RUN mkdir -p /root/workspace /root/.claude

# Pre-configure Claude Code settings (model routing via env vars)
COPY config/settings.json /root/.claude/settings.json

# Git identity for container commits (no push — Worker handles push via GitHub API)
RUN git config --global user.name "Claude Code" && \
    git config --global user.email "claude-code@container.local"

# Entrypoint: download task from R2, run Claude Code, upload results
COPY entrypoint.sh /root/entrypoint.sh
RUN chmod +x /root/entrypoint.sh

WORKDIR /root/workspace
ENTRYPOINT ["/root/entrypoint.sh"]
