#!/usr/bin/env bash
# MOL-134 Step 6b — delete the envchain `moltworker` namespace's 4 Keychain entries.
#
# Run this in your OWN terminal (not inside the Claude Code session —
# `security` is on that session's command deny list per global CLAUDE.md).
#
# Safe to re-run: each delete is idempotent and reports missing entries clearly.
#
# The 4 entries being removed:
#   1. envchain-moltworker · BROWSERBASE_API_KEY
#   2. envchain-moltworker · BROWSERBASE_PROJECT_ID
#   3. envchain-moltworker · CLOUDFLARE_ACCOUNT_ID
#   4. envchain-moltworker · CLOUDFLARE_API_TOKEN      ← already stale (CF err 9109)
#
# envchain's Keychain service-name convention varies by version. This script
# tries the two most common formats per entry — whichever matches wins, the
# other is a no-op.

set -u
VARS=(BROWSERBASE_API_KEY BROWSERBASE_PROJECT_ID CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN)

echo "MOL-134 Step 6b — envchain moltworker namespace cleanup"
echo "========================================================"
echo ""

# 1. Pre-flight enumeration (read-only, prints service names only — never values)
echo "Pre-flight: checking what's currently in the moltworker namespace..."
echo ""
if command -v envchain >/dev/null 2>&1; then
  echo "envchain --list moltworker:"
  envchain --list moltworker 2>&1 || true
else
  echo "(envchain not installed — skipping --list pre-flight)"
fi
echo ""

# 2. Delete each entry, trying both service-name formats
echo "Deleting entries..."
for var in "${VARS[@]}"; do
  removed=0

  # Format A: concatenated service name
  if security delete-generic-password -s "envchain-moltworker.${var}" >/dev/null 2>&1; then
    echo "  [format A] envchain-moltworker.${var} → deleted"
    removed=1
  fi

  # Format B: service + account
  if security delete-generic-password -s "envchain-moltworker" -a "${var}" >/dev/null 2>&1; then
    echo "  [format B] envchain-moltworker / a=${var} → deleted"
    removed=1
  fi

  if [ "$removed" -eq 0 ]; then
    echo "  ${var} → not found in either format (may already be gone, or uses a third format — check Keychain Access.app)"
  fi
done
echo ""

# 3. Verify
echo "Post-delete verification:"
if command -v envchain >/dev/null 2>&1; then
  echo -n "  envchain --list moltworker: "
  out=$(envchain --list moltworker 2>&1)
  if [ -z "$out" ] || echo "$out" | grep -qi "no such\|not found\|nothing"; then
    echo "(empty — namespace gone) ✓"
  else
    echo ""
    echo "$out" | sed 's/^/    /'
    echo "  ↑ still has entries — may need Keychain Access.app manual cleanup"
  fi
  echo -n "  envchain --list | grep moltworker: "
  leftover=$(envchain --list 2>&1 | grep -c moltworker || true)
  echo "${leftover} entries"
fi
echo ""
echo "Done. Report back to Claude Code session so it can mark Step 6b complete."
