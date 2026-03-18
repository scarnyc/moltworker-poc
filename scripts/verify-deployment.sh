#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------------------------
# verify-deployment.sh — Post-deployment verification for moltworker-poc
# Checks health endpoint, D1 tables, R2 skill files, and KV access.
# ---------------------------------------------------------------------------

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BOLD='\033[1m'
NC='\033[0m'

PASS=0
FAIL=0
RESULTS=()

pass() { PASS=$((PASS + 1)); RESULTS+=("${GREEN}PASS${NC}  $1"); echo -e "${GREEN}[PASS]${NC} $1"; }
fail() { FAIL=$((FAIL + 1)); RESULTS+=("${RED}FAIL${NC}  $1"); echo -e "${RED}[FAIL]${NC} $1"; }
heading() { echo -e "\n${BOLD}==> $1${NC}"; }

# --help flag
if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
    cat <<'USAGE'
Usage: scripts/verify-deployment.sh [WORKER_URL]

Post-deployment verification for moltworker-poc.

Checks:
  1. Health endpoint connectivity (GET /api/health)
  2. D1 tables exist (audit_log, sessions, tasks, credentials_meta, pending_confirmations, d1_migrations)
  3. R2 skill files present
  4. KV namespace accessible

Arguments:
  WORKER_URL  Worker URL to check health endpoint (default: reads from wrangler.toml [vars].WORKER_URL)

Prerequisites: wrangler, curl, jq.
USAGE
    exit 0
fi

# ---------------------------------------------------------------------------
# Resolve WORKER_URL
# ---------------------------------------------------------------------------
WORKER_URL="${1:-${WORKER_URL:-}}"
if [[ -z "$WORKER_URL" ]]; then
    # Try to read from wrangler.toml
    if [[ -f wrangler.toml ]]; then
        WORKER_URL=$(grep -E '^WORKER_URL\s*=' wrangler.toml | sed 's/.*=\s*"\(.*\)"/\1/' | tr -d ' ' || true)
    fi
fi

# ---------------------------------------------------------------------------
# 1. Health Endpoint
# ---------------------------------------------------------------------------
heading "Health Endpoint"

if [[ -n "$WORKER_URL" && "$WORKER_URL" != "" ]]; then
    HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 "${WORKER_URL}/api/health" 2>/dev/null || echo "000")
    if [[ "$HTTP_CODE" == "200" ]]; then
        pass "Health endpoint returned 200"
    elif [[ "$HTTP_CODE" == "401" || "$HTTP_CODE" == "403" ]]; then
        pass "Health endpoint reachable (HTTP ${HTTP_CODE} — likely needs JWT, connectivity OK)"
    elif [[ "$HTTP_CODE" == "000" ]]; then
        fail "Health endpoint unreachable (connection failed)"
    else
        fail "Health endpoint returned HTTP ${HTTP_CODE}"
    fi
else
    fail "Health endpoint — WORKER_URL not set (pass as argument or set in wrangler.toml)"
fi

# ---------------------------------------------------------------------------
# 2. D1 Tables
# ---------------------------------------------------------------------------
heading "D1 Tables"

EXPECTED_TABLES=("audit_log" "sessions" "tasks" "credentials_meta" "pending_confirmations" "d1_migrations")
TABLE_OUTPUT=$(wrangler d1 execute moltworker-db --remote --command "SELECT name FROM sqlite_master WHERE type='table'" --json 2>/dev/null || echo "[]")

if [[ "$TABLE_OUTPUT" == "[]" || -z "$TABLE_OUTPUT" ]]; then
    fail "D1 — could not query moltworker-db (database may not exist or migrations not applied)"
else
    FOUND_TABLES=$(echo "$TABLE_OUTPUT" | jq -r '.[].results[]?.name // empty' 2>/dev/null || true)
    ALL_FOUND=true
    MISSING=()
    for table in "${EXPECTED_TABLES[@]}"; do
        if echo "$FOUND_TABLES" | grep -qx "$table"; then
            : # found
        else
            ALL_FOUND=false
            MISSING+=("$table")
        fi
    done
    if [[ "$ALL_FOUND" == true ]]; then
        pass "D1 tables present: ${EXPECTED_TABLES[*]}"
    else
        fail "D1 tables missing: ${MISSING[*]}"
    fi
fi

# ---------------------------------------------------------------------------
# 3. R2 Skill Files
# ---------------------------------------------------------------------------
heading "R2 Skill Files"

SKILL_KEYS=(
    "skills/comprehensive-update/SKILL.md"
    "skills/daily-briefing/SKILL.md"
)

for key in "${SKILL_KEYS[@]}"; do
    r2_key="moltworker-skills/${key}"
    if wrangler r2 object head "$r2_key" &>/dev/null 2>&1; then
        pass "R2 object exists: ${key}"
    else
        fail "R2 object missing: ${key}"
    fi
done

# ---------------------------------------------------------------------------
# 4. R2 Buckets
# ---------------------------------------------------------------------------
heading "R2 Buckets"

R2_BUCKETS=("moltworker-storage" "moltworker-skills" "moltworker-sessions" "moltworker-workspace")
EXISTING_BUCKETS=$(wrangler r2 bucket list 2>/dev/null || echo "ERROR")

if [[ "$EXISTING_BUCKETS" == "ERROR" ]]; then
    fail "Could not list R2 buckets"
else
    for bucket in "${R2_BUCKETS[@]}"; do
        if echo "$EXISTING_BUCKETS" | grep -q "$bucket"; then
            pass "Bucket exists: $bucket"
        else
            fail "Bucket missing: $bucket"
        fi
    done
fi

# ---------------------------------------------------------------------------
# 5. KV Namespace
# ---------------------------------------------------------------------------
heading "KV Namespace"

# Read KV namespace id from wrangler.toml
KV_NS_ID=""
if [[ -f wrangler.toml ]]; then
    # Extract id from [[kv_namespaces]] block
    KV_NS_ID=$(awk '/\[\[kv_namespaces\]\]/{found=1} found && /^id\s*=/{gsub(/.*= *"/,""); gsub(/".*/,""); print; exit}' wrangler.toml || true)
fi

if [[ -z "$KV_NS_ID" || "$KV_NS_ID" == "local" ]]; then
    fail "KV namespace — id in wrangler.toml is not set (still \"local\" or missing)"
else
    if wrangler kv key list --namespace-id "$KV_NS_ID" --limit 1 &>/dev/null 2>&1; then
        pass "KV namespace accessible (id: ${KV_NS_ID})"
    else
        fail "KV namespace not accessible (id: ${KV_NS_ID})"
    fi
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
heading "Verification Summary"

for result in "${RESULTS[@]}"; do
    echo -e "  $result"
done

echo ""
TOTAL=$((PASS + FAIL))
if [[ "$FAIL" -eq 0 ]]; then
    echo -e "${GREEN}${BOLD}All ${TOTAL} checks passed!${NC}"
else
    echo -e "${RED}${BOLD}${FAIL}/${TOTAL} checks failed.${NC} Review issues above."
    exit 1
fi
