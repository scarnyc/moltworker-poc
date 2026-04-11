#!/usr/bin/env bash
set -euo pipefail

# Back up the entire OC workspace from R2 bucket moltworker-workspace (prefix workspace/)
# Uses a temporary Worker to enumerate objects, then wrangler r2 object get to download each.

BUCKET="moltworker-workspace"
PREFIX="workspace/"
BACKUP_DIR="r2-backup"
TMP_WORKER="/tmp/r2-list-worker.mjs"
TMP_TOML="/tmp/r2-list-wrangler.toml"
TMP_KEYS="/tmp/r2-keys.json"
PORT=8787
MAX_WAIT=30

# ── Pre-flight ──────────────────────────────────────────────────────
echo "▸ Pre-flight: checking wrangler auth..."
if ! npx wrangler whoami 2>/dev/null | grep -q "You are logged in"; then
  echo "✗ wrangler is not authenticated. Run 'npx wrangler login' first." >&2
  exit 1
fi
echo "✓ Authenticated"

# ── Step 1: Write temp list worker + config ─────────────────────────
cat > "$TMP_WORKER" << 'WORKER_EOF'
export default {
  async fetch(request, env) {
    const keys = [];
    let cursor;
    do {
      const opts = { prefix: "workspace/", limit: 1000 };
      if (cursor) opts.cursor = cursor;
      const listed = await env.R2_WORKSPACE.list(opts);
      for (const obj of listed.objects) {
        keys.push({ key: obj.key, size: obj.size });
      }
      cursor = listed.truncated ? listed.cursor : null;
    } while (cursor);
    return Response.json({ count: keys.length, objects: keys });
  }
};
WORKER_EOF

cat > "$TMP_TOML" << TOML_EOF
name = "r2-list-temp"
main = "$TMP_WORKER"
compatibility_date = "2026-03-15"

[[r2_buckets]]
binding = "R2_WORKSPACE"
bucket_name = "$BUCKET"
TOML_EOF

echo "✓ Temp worker written"

# ── Step 2: Start wrangler dev --remote, enumerate objects ──────────
echo "▸ Starting wrangler dev --remote (port $PORT)..."
npx wrangler dev --remote --port "$PORT" --config "$TMP_TOML" &>/tmp/r2-list-wrangler.log &
WRANGLER_PID=$!

cleanup() {
  kill "$WRANGLER_PID" 2>/dev/null || true
  rm -f "$TMP_WORKER" "$TMP_TOML" "$TMP_KEYS"
}
trap cleanup EXIT

# Wait for wrangler to be ready
elapsed=0
while ! curl -s "http://localhost:$PORT" >/dev/null 2>&1; do
  sleep 2
  elapsed=$((elapsed + 2))
  if [ "$elapsed" -ge "$MAX_WAIT" ]; then
    echo "✗ wrangler dev did not become ready within ${MAX_WAIT}s" >&2
    echo "  Log: /tmp/r2-list-wrangler.log" >&2
    exit 1
  fi
done
echo "✓ wrangler dev ready (${elapsed}s)"

# Fetch the object list
curl -s "http://localhost:$PORT" > "$TMP_KEYS"
TOTAL=$(jq '.count' "$TMP_KEYS")
echo "✓ Found $TOTAL objects in R2 ($BUCKET/$PREFIX)"

# Kill wrangler — we only needed it for the listing
kill "$WRANGLER_PID" 2>/dev/null || true

# ── Step 3: Download each object ────────────────────────────────────
echo "▸ Downloading to $BACKUP_DIR/ ..."
mkdir -p "$BACKUP_DIR"

COUNTER=0
SKIPPED=0
FAILED=0
jq -r '.objects[].key' "$TMP_KEYS" | while IFS= read -r key; do
  COUNTER=$((COUNTER + 1))

  # Skip directory-marker keys (trailing slash, zero content)
  if [[ "$key" == */ ]]; then
    SKIPPED=$((SKIPPED + 1))
    continue
  fi

  dest="$BACKUP_DIR/$key"
  mkdir -p "$(dirname "$dest")"
  printf "  [%d/%d] %s" "$COUNTER" "$TOTAL" "$key"
  if npx wrangler r2 object get "$BUCKET/$key" --file "$dest" --remote 2>/dev/null; then
    echo " ✓"
  else
    echo " ✗"
    FAILED=$((FAILED + 1))
  fi
done

# ── Step 4: Summary ─────────────────────────────────────────────────
DOWNLOADED=$(find "$BACKUP_DIR" -type f | wc -l | tr -d ' ')
echo ""
echo "═══════════════════════════════════════"
echo "  Backup complete: $DOWNLOADED files"
echo "  Skipped (dir markers): $SKIPPED"
echo "  Failed: $FAILED"
echo "  Location: $BACKUP_DIR/"
echo "═══════════════════════════════════════"
