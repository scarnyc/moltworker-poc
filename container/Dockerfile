FROM node:24-bookworm

# System dependencies + FUSE support for R2 mounts
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip bash curl fuse libfuse2 git \
    && rm -rf /var/lib/apt/lists/*

# Install tigrisfs (S3-compatible FUSE adapter for R2 mounts)
RUN ARCH=$(dpkg --print-architecture) && \
    curl -L -o /tmp/tigrisfs.deb \
    "https://github.com/tigrisdata/tigrisfs/releases/latest/download/tigrisfs_1.2.1_linux_${ARCH}.deb" && \
    dpkg -i /tmp/tigrisfs.deb && \
    rm /tmp/tigrisfs.deb

# OpenClaw (skill framework + shell environment)
# Pin to explicit version; to upgrade, change version + echo string to bust Docker layer cache
# TODO: Add --check-integrity or verify SHA for supply chain security
RUN npm install -g openclaw@2026.3.22 && echo "openclaw-pin-2026-03-22"

# OpenClaw environment
ENV OPENCLAW_HOME=/root/.openclaw
ENV OPENCLAW_STATE_DIR=/root/.openclaw

# Pre-configure OpenClaw
RUN mkdir -p /root/.openclaw
COPY config/.openclaw/openclaw.json /root/.openclaw/openclaw.json
RUN cat /root/.openclaw/openclaw.json | python3 -c "import sys,json; c=json.load(sys.stdin); assert 'captureContent' not in c.get('diagnostics',{}).get('otel',{}), 'captureContent still present!'; print('Config validated: no captureContent, plugins.enabled=' + str(c.get('plugins',{}).get('enabled','?')))"

# MCP stdio bridge — forwards JSON-RPC from OpenClaw to Worker HTTP endpoint
COPY mcp-bridge.js /root/mcp-bridge.js

# Local MCP tools server — container_shell, container_git, container_openclaw_cli
RUN echo "bust-20260401-mol85-86-cli-hotreload" > /dev/null
COPY local-tools.js /root/local-tools.js

# Container entrypoint — prompt mode, gateway mode, or sleep (see entrypoint.sh)
COPY entrypoint.sh /root/entrypoint.sh
RUN chmod +x /root/entrypoint.sh

ENTRYPOINT ["/root/entrypoint.sh"]
