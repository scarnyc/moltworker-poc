#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# sync-productivity-hub-to-r2.sh — Upload productivity-hub memory/ and data/
# directories to R2 workspace bucket for OpenClaw FUSE mount access.
# ---------------------------------------------------------------------------

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BOLD='\033[1m'
NC='\033[0m'

info()    { echo -e "${GREEN}[OK]${NC} $1"; }
skip()    { echo -e "${YELLOW}[SKIP]${NC} $1"; }
err()     { echo -e "${RED}[ERROR]${NC} $1"; }
heading() { echo -e "\n${BOLD}==> $1${NC}"; }

BUCKET="moltworker-workspace"
HUB_DIR="${PRODUCTIVITY_HUB_DIR:-$HOME/Code/productivity-hub}"

if [[ ! -d "$HUB_DIR" ]]; then
    err "Productivity hub not found at $HUB_DIR"
    err "Set PRODUCTIVITY_HUB_DIR to override"
    exit 1
fi

# ---------------------------------------------------------------------------
# 1. Sync memory/ (recursive, skip .DS_Store)
# ---------------------------------------------------------------------------
heading "Syncing memory/ to R2"

if [[ -d "$HUB_DIR/memory" ]]; then
    file_count=0
    while IFS= read -r -d '' file; do
        rel="${file#$HUB_DIR/}"
        if npx wrangler r2 object put "$BUCKET/workspace/$rel" --file="$file" --remote &>/dev/null; then
            info "Uploaded workspace/$rel"
            ((file_count++))
        else
            err "Failed to upload workspace/$rel"
        fi
    done < <(find "$HUB_DIR/memory" -type f -not -name ".DS_Store" -not -path "*/archive/*" -print0)
    info "Synced $file_count memory files"
else
    skip "No memory/ directory found at $HUB_DIR/memory"
fi

# ---------------------------------------------------------------------------
# 2. Sync data/ (flat, skip logs/ subdirectory)
# ---------------------------------------------------------------------------
heading "Syncing data/ to R2"

if [[ -d "$HUB_DIR/data" ]]; then
    file_count=0
    while IFS= read -r -d '' file; do
        rel="${file#$HUB_DIR/}"
        if npx wrangler r2 object put "$BUCKET/workspace/$rel" --file="$file" --remote &>/dev/null; then
            info "Uploaded workspace/$rel"
            ((file_count++))
        else
            err "Failed to upload workspace/$rel"
        fi
    done < <(find "$HUB_DIR/data" -maxdepth 1 -type f -print0)
    info "Synced $file_count data files"
else
    skip "No data/ directory found at $HUB_DIR/data"
fi

echo -e "\n${GREEN}${BOLD}Productivity hub sync complete!${NC}"
