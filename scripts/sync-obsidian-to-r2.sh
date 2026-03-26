#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# sync-obsidian-to-r2.sh — Incremental sync of Obsidian vault .md files to R2
# Uploads only files modified since last sync. Runs via launchd daily.
# ---------------------------------------------------------------------------

DEFAULT_VAULT="$HOME/Will's Vault"
VAULT_DIR="${OBSIDIAN_VAULT_DIR:-$DEFAULT_VAULT}"
BUCKET="moltworker-workspace"
R2_PREFIX="workspace/obsidian"
TIMESTAMP_FILE="$HOME/.moltworker-obsidian-sync-timestamp"

# Use epoch 0 if no timestamp file exists (first run syncs everything)
if [[ -f "$TIMESTAMP_FILE" ]]; then
    LAST_SYNC=$(cat "$TIMESTAMP_FILE")
else
    LAST_SYNC="1970-01-01T00:00:00"
fi

if [[ ! -d "$VAULT_DIR" ]]; then
    echo "ERROR: Obsidian vault not found at $VAULT_DIR"
    echo "Set OBSIDIAN_VAULT_DIR to override"
    exit 1
fi

echo "Syncing Obsidian vault: $VAULT_DIR"
echo "Last sync: $LAST_SYNC"

synced=0
failed=0

# Find .md files modified since last sync
while IFS= read -r -d '' file; do
    rel="${file#$VAULT_DIR/}"
    r2_key="$BUCKET/$R2_PREFIX/$rel"

    err=$(npx wrangler r2 object put "$r2_key" --file="$file" --remote 2>&1 >/dev/null) && rc=0 || rc=$?
    if [[ $rc -eq 0 ]]; then
        echo "  [OK] $rel"
        ((synced++))
    else
        echo "  [FAIL] $rel"
        echo "        $err" | head -3
        ((failed++))
    fi
done < <(find "$VAULT_DIR" -name "*.md" -newer "$TIMESTAMP_FILE" -type f -not -path "*/.trash/*" -not -name ".DS_Store" -print0 2>/dev/null || find "$VAULT_DIR" -name "*.md" -type f -not -path "*/.trash/*" -not -name ".DS_Store" -print0)

# Always advance timestamp so incremental sync works.
# Files with unsupported characters (Unicode, trailing dots) will 403 permanently —
# they need to be renamed in Obsidian, not retried forever.
date -u +"%Y-%m-%dT%H:%M:%S" > "$TIMESTAMP_FILE"

echo ""
echo "Sync complete: $synced uploaded, $failed failed"
[[ $failed -eq 0 ]]
