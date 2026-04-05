#!/usr/bin/env bash
# =============================================================================
# moltworker-poc — Remote Claude Code Environment Setup
# Paste into: claude.ai > Environment Settings > Setup Script
#
# Expects env vars injected by claude.ai before this script runs:
#   CLOUDFLARE_API_TOKEN, CF_ACCOUNT_ID, GITHUB_TOKEN (see remote-env.example)
#
# Pre-installed in CC sandbox: Node 22, pnpm, jq, corepack
# This script adds: gh CLI, project deps, git config, auth
# =============================================================================
set -euo pipefail

info()  { printf '\033[0;32m[OK]\033[0m %s\n' "$1"; }
skip()  { printf '\033[1;33m[SKIP]\033[0m %s\n' "$1"; }
warn()  { printf '\033[1;33m[WARN]\033[0m %s\n' "$1"; }

GH_VERSION="2.74.0"

# ---- 1. gh CLI (standalone tarball — no sudo/apt needed) ----
if command -v gh &>/dev/null; then
  skip "gh CLI already installed ($(gh --version | head -1))"
else
  GH_TAR="gh_${GH_VERSION}_linux_amd64.tar.gz"
  GH_URL="https://github.com/cli/cli/releases/download/v${GH_VERSION}/${GH_TAR}"
  tmpdir=$(mktemp -d)
  curl -sL "$GH_URL" -o "${tmpdir}/${GH_TAR}"
  tar -xzf "${tmpdir}/${GH_TAR}" -C "$tmpdir"
  INSTALL_DIR="/usr/local/bin"
  if [ ! -w "$INSTALL_DIR" ]; then
    INSTALL_DIR="$HOME/.local/bin"
    mkdir -p "$INSTALL_DIR"
    export PATH="$INSTALL_DIR:$PATH"
  fi
  cp "${tmpdir}/gh_${GH_VERSION}_linux_amd64/bin/gh" "${INSTALL_DIR}/gh"
  chmod +x "${INSTALL_DIR}/gh"
  rm -rf "$tmpdir"
  info "gh CLI ${GH_VERSION} installed"
fi

# ---- 2. Project dependencies ----
# $0-relative works when run as .claude/remote-setup.sh; remote env needs search
if [ -f "$(dirname "$0")/../package.json" ]; then
  cd "$(dirname "$0")/.."
elif [ -f "./package.json" ]; then
  : # already in project root
else
  # Remote CC sandbox: repo cloned under $HOME
  PROJECT_DIR=$(find "$HOME" -maxdepth 3 -name "pnpm-lock.yaml" 2>/dev/null | head -1 | xargs dirname 2>/dev/null || true)
  [ -n "$PROJECT_DIR" ] && cd "$PROJECT_DIR"
fi

if [ -f "package.json" ]; then
  if [ -d node_modules ] && [ -f node_modules/.modules.yaml ]; then
    skip "node_modules already installed"
  else
    CI=true pnpm install --frozen-lockfile 2>/dev/null || CI=true pnpm install
    info "Project dependencies installed"
  fi
else
  warn "package.json not found — skipping pnpm install (SessionStart hook will handle it)"
fi

# ---- 3. Git configuration ----
git config --global user.name "${GIT_USER_NAME:-Claude Code}"
git config --global user.email "${GIT_USER_EMAIL:-noreply@users.noreply.github.com}"
info "Git configured as $(git config user.name) <$(git config user.email)>"

# ---- 4. gh CLI authentication ----
if [ -n "${GITHUB_TOKEN:-}" ]; then
  echo "$GITHUB_TOKEN" | gh auth login --with-token 2>/dev/null \
    && info "gh CLI authenticated" \
    || warn "gh auth login failed"
else
  warn "GITHUB_TOKEN not set — gh CLI unauthenticated"
fi

# ---- 5. Wrangler auth check ----
if [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
  npx wrangler whoami >/dev/null 2>&1 && info "wrangler authenticated" || warn "wrangler whoami failed"
else
  warn "CLOUDFLARE_API_TOKEN not set — wrangler commands will fail"
fi

# ---- 6. Jira MCP server (requires python3 + pip) ----
export PATH="$HOME/.local/bin:$PATH"
if command -v jira-mcp &>/dev/null; then
  skip "jira-mcp already installed"
else
  pip install git+https://github.com/scarnyc/jira-mcp-server \
    && info "jira-mcp server installed" \
    || warn "jira-mcp install failed (python/pip may not be available)"
fi

# ---- 7. Register Jira MCP server in user-level config ----
if command -v jira-mcp &>/dev/null && [ -n "${JIRA_URL:-}" ]; then
  MCP_FILE="$HOME/.claude/.mcp.json"
  mkdir -p "$HOME/.claude"
  if [ -f "$MCP_FILE" ]; then
    jq '.mcpServers.jira = {"command": "jira-mcp", "args": ["--transport", "stdio"], "env": {"JIRA_URL": "'"${JIRA_URL}"'", "JIRA_USERNAME": "'"${JIRA_USERNAME}"'", "JIRA_API_TOKEN": "'"${JIRA_API_TOKEN}"'"}}' \
      "$MCP_FILE" > "${MCP_FILE}.tmp" && mv "${MCP_FILE}.tmp" "$MCP_FILE"
  else
    cat > "$MCP_FILE" << MCPEOF
{
  "mcpServers": {
    "jira": {
      "command": "jira-mcp",
      "args": ["--transport", "stdio"],
      "env": {
        "JIRA_URL": "${JIRA_URL}",
        "JIRA_USERNAME": "${JIRA_USERNAME}",
        "JIRA_API_TOKEN": "${JIRA_API_TOKEN}"
      }
    }
  }
}
MCPEOF
  fi
  info "jira MCP server registered in $MCP_FILE"
else
  [ -z "${JIRA_URL:-}" ] && skip "JIRA_URL not set — jira MCP not configured"
fi

# ---- Summary ----
echo ""
echo "=== moltworker-poc Environment Ready ==="
echo "  Node:     $(node -v)"
echo "  pnpm:     $(pnpm -v)"
echo "  gh:       $(gh --version 2>/dev/null | head -1 || echo 'not installed')"
echo "  wrangler: $(npx wrangler --version 2>/dev/null || echo 'not available')"
echo "  jq:       $(jq --version 2>/dev/null || echo 'not installed')"
echo "  jira-mcp: $(jira-mcp --help >/dev/null 2>&1 && echo 'installed' || echo 'not installed')"
echo "========================================="
