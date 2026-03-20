FROM node:24-bookworm

# System dependencies + FUSE support for R2 mounts
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip bash curl fuse libfuse2 \
    && rm -rf /var/lib/apt/lists/*

# Install tigrisfs (S3-compatible FUSE adapter for R2 mounts)
RUN ARCH=$(dpkg --print-architecture) && \
    curl -L -o /tmp/tigrisfs.tar.gz \
    "https://github.com/tigrisdata/tigrisfs/releases/latest/download/tigrisfs-linux-${ARCH}.tar.gz" && \
    tar -xzf /tmp/tigrisfs.tar.gz -C /usr/local/bin/ && \
    chmod +x /usr/local/bin/tigrisfs && \
    rm /tmp/tigrisfs.tar.gz

# OpenClaw (skill framework + shell environment)
RUN npm install -g openclaw

# OpenClaw environment
ENV OPENCLAW_HOME=/root/.openclaw
ENV OPENCLAW_STATE_DIR=/root/.openclaw

# Pre-configure OpenClaw (minimal — no proxy, no MCP, no LLM config)
RUN mkdir -p /root/.openclaw
COPY config/.openclaw/openclaw.json /root/.openclaw/openclaw.json

# Container entrypoint — prompt mode, gateway mode, or sleep (see entrypoint.sh)
COPY entrypoint.sh /root/entrypoint.sh
RUN chmod +x /root/entrypoint.sh

ENTRYPOINT ["/root/entrypoint.sh"]
