#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------------------------
# setup-cloudflare.sh — Idempotent Cloudflare resource provisioning
# Creates D1 database, R2 buckets, KV namespace, runs migrations,
# uploads skill files, and prints manual steps checklist.
# ---------------------------------------------------------------------------

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BOLD='\033[1m'
NC='\033[0m' # No Color

info()    { echo -e "${GREEN}[OK]${NC} $1"; }
skip()    { echo -e "${YELLOW}[SKIP]${NC} $1"; }
err()     { echo -e "${RED}[ERROR]${NC} $1"; }
heading() { echo -e "\n${BOLD}==> $1${NC}"; }

# --help flag
if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
    cat <<'USAGE'
Usage: scripts/setup-cloudflare.sh

Idempotent Cloudflare resource provisioning for moltworker-poc.

Creates:
  - D1 database:  moltworker-db
  - R2 buckets:   moltworker-storage, moltworker-skills, moltworker-sessions, moltworker-workspace
  - KV namespace: moltworker-kv

Then:
  - Runs D1 migrations
  - Uploads skill files to R2
  - Prints manual steps checklist (secrets, vars, AI Gateway, Telegram)

Prerequisites: wrangler, jq, authenticated wrangler session.
USAGE
    exit 0
fi

# ---------------------------------------------------------------------------
# 1. Prerequisites
# ---------------------------------------------------------------------------
heading "Checking prerequisites"

if ! command -v wrangler &>/dev/null; then
    err "wrangler CLI not found. Install with: npm install -g wrangler"
    exit 1
fi
info "wrangler installed"

if ! command -v jq &>/dev/null; then
    err "jq not found. Install with: brew install jq"
    exit 1
fi
info "jq installed"

if ! wrangler whoami &>/dev/null 2>&1; then
    err "wrangler not authenticated. Run: wrangler login"
    exit 1
fi
info "wrangler authenticated"

# ---------------------------------------------------------------------------
# 2. D1 Database
# ---------------------------------------------------------------------------
heading "D1 Database: moltworker-db"

D1_ID=""
EXISTING_DB=$(wrangler d1 list --json 2>/dev/null | jq -r '.[] | select(.name == "moltworker-db") | .uuid' || true)

if [[ -n "$EXISTING_DB" ]]; then
    D1_ID="$EXISTING_DB"
    skip "moltworker-db already exists (id: ${D1_ID})"
else
    CREATE_OUTPUT=$(wrangler d1 create moltworker-db 2>&1)
    D1_ID=$(echo "$CREATE_OUTPUT" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
    if [[ -z "$D1_ID" ]]; then
        err "Failed to capture D1 database_id from output:"
        echo "$CREATE_OUTPUT"
        exit 1
    fi
    info "Created moltworker-db (id: ${D1_ID})"
fi

# ---------------------------------------------------------------------------
# 3. R2 Buckets
# ---------------------------------------------------------------------------
heading "R2 Buckets"

R2_BUCKETS=("moltworker-storage" "moltworker-skills" "moltworker-sessions" "moltworker-workspace")
EXISTING_BUCKETS=$(wrangler r2 bucket list --json 2>/dev/null | jq -r '.[].name' || true)

for bucket in "${R2_BUCKETS[@]}"; do
    if echo "$EXISTING_BUCKETS" | grep -qx "$bucket"; then
        skip "$bucket already exists"
    else
        if wrangler r2 bucket create "$bucket" &>/dev/null; then
            info "Created $bucket"
        else
            err "Failed to create $bucket"
            exit 1
        fi
    fi
done

# ---------------------------------------------------------------------------
# 4. KV Namespace
# ---------------------------------------------------------------------------
heading "KV Namespace: moltworker-kv"

KV_ID=""
EXISTING_KV=$(wrangler kv namespace list --json 2>/dev/null | jq -r '.[] | select(.title == "moltworker-kv") | .id' || true)

if [[ -n "$EXISTING_KV" ]]; then
    KV_ID="$EXISTING_KV"
    skip "moltworker-kv already exists (id: ${KV_ID})"
else
    KV_OUTPUT=$(wrangler kv namespace create moltworker-kv 2>&1)
    KV_ID=$(echo "$KV_OUTPUT" | grep -oE '[0-9a-f]{32}' | head -1)
    if [[ -z "$KV_ID" ]]; then
        err "Failed to capture KV namespace_id from output:"
        echo "$KV_OUTPUT"
        exit 1
    fi
    info "Created moltworker-kv (id: ${KV_ID})"
fi

# ---------------------------------------------------------------------------
# 5. Update wrangler.toml with real IDs
# ---------------------------------------------------------------------------
heading "Updating wrangler.toml"

WRANGLER_TOML="wrangler.toml"

if [[ -f "$WRANGLER_TOML" ]]; then
    # Update D1 database_id
    CURRENT_D1=$(grep -A2 '^\[\[d1_databases\]\]' "$WRANGLER_TOML" | grep 'database_id' | grep -oE '"[^"]+"' | tr -d '"')
    if [[ "$CURRENT_D1" == "local" ]]; then
        sed -i.bak "s/database_id = \"local\"/database_id = \"${D1_ID}\"/" "$WRANGLER_TOML"
        rm -f "${WRANGLER_TOML}.bak"
        info "Updated D1 database_id in wrangler.toml"
    elif [[ "$CURRENT_D1" == "$D1_ID" ]]; then
        skip "D1 database_id already set in wrangler.toml"
    else
        skip "D1 database_id already set to a different value (${CURRENT_D1})"
    fi

    # Update KV namespace id
    CURRENT_KV=$(grep -A2 '^\[\[kv_namespaces\]\]' "$WRANGLER_TOML" | grep '^id' | grep -oE '"[^"]+"' | tr -d '"')
    if [[ "$CURRENT_KV" == "local" ]]; then
        sed -i.bak "s/^id = \"local\"/id = \"${KV_ID}\"/" "$WRANGLER_TOML"
        rm -f "${WRANGLER_TOML}.bak"
        info "Updated KV namespace id in wrangler.toml"
    elif [[ "$CURRENT_KV" == "$KV_ID" ]]; then
        skip "KV namespace id already set in wrangler.toml"
    else
        skip "KV namespace id already set to a different value (${CURRENT_KV})"
    fi
else
    err "wrangler.toml not found — update manually:"
    echo "  database_id = \"${D1_ID}\""
    echo "  id = \"${KV_ID}\""
fi

echo -e "\n  D1 database_id: ${GREEN}${D1_ID}${NC}"
echo -e "  KV namespace id: ${GREEN}${KV_ID}${NC}"

# ---------------------------------------------------------------------------
# 6. D1 Migrations
# ---------------------------------------------------------------------------
heading "Running D1 migrations"

if wrangler d1 migrations apply moltworker-db --remote 2>&1; then
    info "D1 migrations applied"
else
    err "D1 migrations failed"
    exit 1
fi

# ---------------------------------------------------------------------------
# 7. Upload skill files to R2
# ---------------------------------------------------------------------------
heading "Uploading skill files to R2"

# Scan skills for security issues before upload (requires skill-scanner)
if command -v skill-scanner &>/dev/null; then
    heading "Scanning skills for security issues"
    for skill_dir in skills/*/; do
        skill_name=$(basename "$skill_dir")
        if skill-scanner scan "$skill_dir" --policy strict --fail-on-severity high --format summary &>/dev/null; then
            info "Skill $skill_name passed security scan"
        else
            err "Skill $skill_name FAILED security scan — aborting upload"
            exit 1
        fi
    done
else
    skip "skill-scanner not installed — skipping security scan (install: pip install cisco-ai-skill-scanner)"
fi

SKILL_FILES=(
    "skills/comprehensive-update/SKILL.md"
    "skills/daily-briefing/SKILL.md"
)

for skill_file in "${SKILL_FILES[@]}"; do
    r2_key="moltworker-skills/${skill_file}"
    if [[ -f "$skill_file" ]]; then
        if wrangler r2 object put "$r2_key" --file "$skill_file" --remote &>/dev/null; then
            info "Uploaded $r2_key"
        else
            err "Failed to upload $r2_key"
            exit 1
        fi
    else
        err "File not found: $skill_file"
        exit 1
    fi
done

# ---------------------------------------------------------------------------
# 8. Upload workspace files to R2
# ---------------------------------------------------------------------------
heading "Uploading workspace files to R2"

WORKSPACE_FILES=(
    "workspace/SOUL.md"
    "workspace/AGENTS.md"
    "workspace/USER.md"
    "workspace/TOOLS.md"
    "workspace/IDENTITY.md"
    "workspace/HEARTBEAT.md"
    "workspace/BOOTSTRAP.md"
)

for workspace_file in "${WORKSPACE_FILES[@]}"; do
    filename=$(basename "$workspace_file")
    r2_key="moltworker-workspace/workspace/${filename}"
    if [[ -f "$workspace_file" ]]; then
        if wrangler r2 object put "$r2_key" --file "$workspace_file" --remote &>/dev/null; then
            info "Uploaded workspace/${filename}"
        else
            err "Failed to upload workspace/${filename}"
            exit 1
        fi
    else
        err "File not found: $workspace_file"
        exit 1
    fi
done

# ---------------------------------------------------------------------------
# 8b. Upload openclaw.json to R2 workspace
# ---------------------------------------------------------------------------
heading "Uploading openclaw.json to R2"

if [[ -f "openclaw.json" ]]; then
    if wrangler r2 object put "moltworker-workspace/workspace/openclaw.json" --file "openclaw.json" --remote &>/dev/null; then
        info "Uploaded openclaw.json"
    else
        err "Failed to upload openclaw.json"
        exit 1
    fi
else
    err "openclaw.json not found at project root"
    exit 1
fi

# ---------------------------------------------------------------------------
# 8c. Sync productivity-hub data to R2 workspace
# ---------------------------------------------------------------------------
heading "Syncing productivity-hub to R2 workspace"

if [[ -f "scripts/sync-productivity-hub-to-r2.sh" ]]; then
    bash scripts/sync-productivity-hub-to-r2.sh || skip "Productivity hub sync failed (non-fatal)"
else
    skip "scripts/sync-productivity-hub-to-r2.sh not found"
fi

# ---------------------------------------------------------------------------
# 9. Upload TASKS.md from productivity-hub (if available)
# ---------------------------------------------------------------------------
heading "Uploading TASKS.md to R2 workspace"

TASKS_FILE="${HOME}/Code/productivity-hub/TASKS.md"
if [[ -f "$TASKS_FILE" ]]; then
    if wrangler r2 object put "moltworker-workspace/workspace/TASKS.md" --file "$TASKS_FILE" --remote &>/dev/null; then
        info "Uploaded workspace/TASKS.md from productivity-hub"
    else
        err "Failed to upload workspace/TASKS.md"
        exit 1
    fi
else
    skip "TASKS.md not found at $TASKS_FILE — upload manually if needed"
fi

# ---------------------------------------------------------------------------
# 10. Manual steps checklist
# ---------------------------------------------------------------------------
heading "Manual Steps Checklist"

echo -e "${BOLD}1. Set secrets via wrangler secret put:${NC}"
SECRETS=(
    "OPENAI_API_KEY"
    "SANDBOX_AUTH_TOKEN"
    "ATLASSIAN_API_TOKEN"
    "ATLASSIAN_EMAIL"
    "ATLASSIAN_DOMAIN"
    "GOOGLE_CLIENT_ID"
    "GOOGLE_CLIENT_SECRET"
    "GOOGLE_FULL_SCOPE_REFRESH_TOKEN"
    "GOOGLE_REFRESH_TOKEN_READONLY"
    "GRANOLA_API_KEY"
    "BRAVE_SEARCH_KEY"
    "TELEGRAM_BOT_TOKEN"
    "CODE_DEPLOY_KEY"
)
for secret in "${SECRETS[@]}"; do
    echo "   wrangler secret put $secret"
done

echo ""
echo -e "${BOLD}2. Update wrangler.toml [vars]:${NC}"
echo "   TELEGRAM_CHAT_ID  = \"<your-telegram-chat-id>\""
echo "   AI_GATEWAY_URL    = \"https://gateway.ai.cloudflare.com/v1/<account-id>/moltworker\""
echo "   WORKER_URL        = \"https://moltworker.<your-subdomain>.workers.dev\""
echo "   ENVIRONMENT       = \"production\""

echo ""
echo -e "${BOLD}3. Create AI Gateway:${NC}"
echo "   Cloudflare Dashboard > AI > AI Gateway > Create gateway"
echo "   Name: moltworker"

echo ""
echo -e "${BOLD}4. Create Telegram bot:${NC}"
echo "   Message @BotFather on Telegram > /newbot"
echo "   Set webhook: https://api.telegram.org/bot<TOKEN>/setWebhook?url=<WORKER_URL>/api/telegram/webhook"

echo ""
echo -e "${GREEN}${BOLD}Setup complete!${NC} Run ${BOLD}scripts/verify-deployment.sh${NC} after deploying to verify."
