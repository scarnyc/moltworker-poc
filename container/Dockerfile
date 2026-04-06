# ---------------------------------------------------------------------------
# Stage 1: Build Control UI assets from OpenClaw source
# The npm package ships without pre-built Vite+Lit SPA assets.
# Clone the repo, build the UI, copy dist/control-ui to the runtime stage.
# ---------------------------------------------------------------------------
FROM node:24-bookworm AS ui-builder
RUN npm install -g pnpm
RUN git clone --depth 1 --branch v2026.3.28 https://github.com/openclaw/openclaw.git /tmp/openclaw \
    || git clone --depth 1 https://github.com/openclaw/openclaw.git /tmp/openclaw
WORKDIR /tmp/openclaw
RUN pnpm install --frozen-lockfile || pnpm install
RUN OPENCLAW_CONTROL_UI_BASE_PATH=/control/ pnpm ui:build
RUN ls -la dist/control-ui/ && echo "Control UI assets built successfully"

# ---------------------------------------------------------------------------
# Stage 2: Runtime container
# ---------------------------------------------------------------------------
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
RUN npm install -g openclaw@2026.3.28 && echo "openclaw-pin-2026-03-28"

# Copy pre-built Control UI assets from builder stage
COPY --from=ui-builder /tmp/openclaw/dist/control-ui /usr/local/lib/node_modules/openclaw/dist/control-ui

# Crawl4AI for container_web_crawl tool (Browserbase CDP, no local Chromium)
RUN PLAYWRIGHT_BROWSERS_PATH=0 pip3 install --break-system-packages "crawl4ai>=0.8.6,<0.9" \
    && python3 -c "import crawl4ai; print('crawl4ai', crawl4ai.__version__, 'ok')"

# OpenClaw environment
ENV OPENCLAW_HOME=/root/.openclaw
ENV OPENCLAW_STATE_DIR=/root/.openclaw

# Pre-configure OpenClaw
RUN mkdir -p /root/.openclaw
COPY config/.openclaw/openclaw.json /root/.openclaw/openclaw.json
RUN cat /root/.openclaw/openclaw.json | python3 -c "import sys,json; c=json.load(sys.stdin); assert 'captureContent' not in c.get('diagnostics',{}).get('otel',{}), 'captureContent still present!'; m=c.get('agents',{}).get('defaults',{}).get('model',{}); print('Config validated: primary=' + str(m.get('primary','?')) + ', plugins.enabled=' + str(c.get('plugins',{}).get('enabled','?')))"

# MCP stdio bridge — forwards JSON-RPC from OpenClaw to Worker HTTP endpoint
COPY mcp-bridge.js /root/mcp-bridge.js

# Local MCP tools server — container_shell, container_git, container_openclaw_cli, container_web_crawl
RUN echo "bust-20260406-version-audit-ping" > /dev/null
COPY local-tools.js /root/local-tools.js

# Crawl4AI runner — Python wrapper for web crawling
COPY crawl4ai-runner.py /root/crawl4ai-runner.py

# Container entrypoint — prompt mode, gateway mode, or sleep (see entrypoint.sh)
COPY entrypoint.sh /root/entrypoint.sh
RUN chmod +x /root/entrypoint.sh && md5sum /root/entrypoint.sh > /root/.entrypoint-checksum

ENTRYPOINT ["/root/entrypoint.sh"]
