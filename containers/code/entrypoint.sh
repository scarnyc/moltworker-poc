#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# Claude Code Container Entrypoint
#
# Task I/O via R2 S3 API (no FUSE mount):
# 1. Download task prompt from R2 (written by Worker before spawn)
# 2. Run Claude Code in headless mode
# 3. Upload result + status to R2 (Worker polls for completion)
# 4. POST delegation callback to Worker
#
# Security: No service credentials. ANTHROPIC_API_KEY = SANDBOX_AUTH_TOKEN
# (authenticates to Worker LLM proxy, not real Anthropic API).
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Health check server — @cloudflare/containers health-checks TCP port 33
# after start(). Without a listener, it retries for 8s then throws
# "there is no container instance that can be provided to this durable object".
# ---------------------------------------------------------------------------
node -e "require('http').createServer((q,s)=>{s.writeHead(200);s.end('ok')}).listen(33)" &
HEALTH_PID=$!

# ---------------------------------------------------------------------------
# Required environment variables
# ---------------------------------------------------------------------------
required_vars=(
  "ANTHROPIC_API_KEY"
  "ANTHROPIC_BASE_URL"
  "SANDBOX_AUTH_TOKEN"
  "WORKER_URL"
  "SESSION_ID"
  "AWS_ACCESS_KEY_ID"
  "AWS_SECRET_ACCESS_KEY"
  "CF_ACCOUNT_ID"
)

for var in "${required_vars[@]}"; do
  if [ -z "${!var:-}" ]; then
    echo "ERROR: Required env var $var is not set" >&2
    exit 1
  fi
done

R2_ENDPOINT="https://${CF_ACCOUNT_ID}.r2.cloudflarestorage.com"
R2_BUCKET="moltworker-workspace"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

lifecycle_ping() {
  local phase="$1"
  curl -sS --max-time 5 \
    -X POST "${WORKER_URL}/api/sandbox/audit" \
    -H "Authorization: Bearer ${SANDBOX_AUTH_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "{\"action\":\"container:lifecycle:code:${phase}\",\"sessionId\":\"${SESSION_ID}\"}" \
    >/dev/null 2>&1 || true
}

r2_download() {
  local key="$1" dest="$2"
  curl -sS -f --max-time 30 \
    -X GET "${R2_ENDPOINT}/${R2_BUCKET}/${key}" \
    -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" \
    --aws-sigv4 "aws:amz:auto:s3" \
    -u "${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}" \
    -o "${dest}"
}

r2_upload() {
  local key="$1" file="$2"
  # Invariant #4: enforce per-file size cap (5 MB) to prevent unbounded R2 writes
  local MAX_UPLOAD_BYTES=5242880
  local file_size
  file_size=$(stat -c%s "${file}" 2>/dev/null || echo 0)
  if [ "${file_size}" -gt "${MAX_UPLOAD_BYTES}" ]; then
    echo "WARN: Skipping upload of ${key} — file too large (${file_size} bytes > ${MAX_UPLOAD_BYTES})" >&2
    return 1
  fi
  curl -sS -f --max-time 30 \
    -X PUT "${R2_ENDPOINT}/${R2_BUCKET}/${key}" \
    -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" \
    --aws-sigv4 "aws:amz:auto:s3" \
    -u "${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}" \
    --data-binary "@${file}"
}

r2_upload_string() {
  local key="$1" content="$2"
  echo -n "${content}" | curl -sS -f --max-time 10 \
    -X PUT "${R2_ENDPOINT}/${R2_BUCKET}/${key}" \
    -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" \
    --aws-sigv4 "aws:amz:auto:s3" \
    -u "${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}" \
    --data-binary @-
}

# ---------------------------------------------------------------------------
# Graceful shutdown
# ---------------------------------------------------------------------------
cleanup() {
  echo "SIGTERM received — uploading partial results"
  if [ -f /tmp/result.md ]; then
    r2_upload "${SESSION_ID}/.task/result.md" /tmp/result.md || true
  fi
  r2_upload_string "${SESSION_ID}/.task/status" "error" || true
  lifecycle_ping "sigterm"
  exit 143
}
trap cleanup SIGTERM

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
echo "Code Container starting. Session: ${SESSION_ID}"
lifecycle_ping "entrypoint_start"

# 1. Download task prompt from R2
echo "Downloading task from R2..."
RETRY=0
MAX_RETRY=12  # 60 seconds max wait
while ! r2_download "${SESSION_ID}/.task/prompt.md" /tmp/prompt.md 2>/dev/null; do
  RETRY=$((RETRY + 1))
  if [ "$RETRY" -ge "$MAX_RETRY" ]; then
    echo "ERROR: Task prompt not found in R2 after ${MAX_RETRY} retries" >&2
    r2_upload_string "${SESSION_ID}/.task/status" "error" || true
    lifecycle_ping "task_not_found"
    exit 1
  fi
  sleep 5
done
echo "Task prompt downloaded."
lifecycle_ping "task_downloaded"

# Read task content
TASK_CONTENT="$(cat /tmp/prompt.md)"

# 2. Download repo metadata if available
REPO_INFO=""
if r2_download "${SESSION_ID}/.task/repo.json" /tmp/repo.json 2>/dev/null; then
  REPO_NAME="$(jq -r '.repo // empty' /tmp/repo.json 2>/dev/null || true)"
  CLONE_URL="$(jq -r '.cloneUrl // empty' /tmp/repo.json 2>/dev/null || true)"
  if [ -n "${CLONE_URL}" ]; then
    echo "Cloning repo: ${CLONE_URL}"
    git clone --depth 1 "${CLONE_URL}" /root/workspace/repo 2>&1 || {
      echo "WARN: git clone failed — continuing without repo" >&2
    }
    if [ -d /root/workspace/repo ]; then
      cd /root/workspace/repo
      REPO_INFO="Working in cloned repo: ${REPO_NAME}"
    fi
  fi
fi

# 3. Run Claude Code
echo "Running Claude Code..."
lifecycle_ping "claude_starting"

set +e
timeout 1800 claude --bare \
  -p "${TASK_CONTENT}" \
  --model sonnet \
  --allowedTools "Bash,Read,Write,Edit,Glob,Grep" \
  --output-format text \
  > /tmp/result.md 2>/tmp/claude-stderr.log
EXIT_CODE=$?
set -e

echo "Claude Code exited with code: ${EXIT_CODE}"

# 4. Generate diff if in a git repo
if [ -d .git ]; then
  git add -A 2>/dev/null || true
  git diff --cached --stat > /tmp/diff-stat.txt 2>/dev/null || true
  git diff --cached > /tmp/patch.diff 2>/dev/null || true

  # Build diff.json for the Worker to parse
  FILE_COUNT=$(git diff --cached --numstat 2>/dev/null | wc -l || echo "0")
  INSERTIONS=$(git diff --cached --numstat 2>/dev/null | awk '{s+=$1} END {print s+0}' || echo "0")
  DELETIONS=$(git diff --cached --numstat 2>/dev/null | awk '{s+=$2} END {print s+0}' || echo "0")
  FILES_JSON=$(git diff --cached --name-only 2>/dev/null | jq -R -s 'split("\n") | map(select(length > 0))' || echo '[]')

  jq -n \
    --argjson hasChanges "$([ "$FILE_COUNT" -gt 0 ] && echo true || echo false)" \
    --argjson fileCount "${FILE_COUNT}" \
    --argjson files "${FILES_JSON}" \
    --argjson insertions "${INSERTIONS}" \
    --argjson deletions "${DELETIONS}" \
    '{hasChanges: $hasChanges, fileCount: $fileCount, files: $files, insertions: $insertions, deletions: $deletions}' \
    > /tmp/diff.json 2>/dev/null || true
fi

# 5. Upload results to R2
echo "Uploading results to R2..."
r2_upload "${SESSION_ID}/.task/result.md" /tmp/result.md || true

if [ -f /tmp/diff.json ]; then
  r2_upload "${SESSION_ID}/.task/diff.json" /tmp/diff.json || true
fi
if [ -f /tmp/patch.diff ] && [ -s /tmp/patch.diff ]; then
  r2_upload "${SESSION_ID}/.task/patch.diff" /tmp/patch.diff || true
fi
if [ -f /tmp/claude-stderr.log ]; then
  r2_upload "${SESSION_ID}/.task/stderr.log" /tmp/claude-stderr.log || true
fi

# 6. Signal completion
if [ "$EXIT_CODE" -eq 0 ]; then
  r2_upload_string "${SESSION_ID}/.task/status" "done"
  lifecycle_ping "claude_completed"
  echo "Claude Code completed successfully."
else
  r2_upload_string "${SESSION_ID}/.task/status" "error"
  lifecycle_ping "claude_failed"
  echo "Claude Code failed with exit code: ${EXIT_CODE}" >&2
fi

# 7. POST delegation callback to Worker
ERROR_SUMMARY=""
if [ "$EXIT_CODE" -ne 0 ] && [ -f /tmp/claude-stderr.log ]; then
  ERROR_SUMMARY="$(tail -c 1000 /tmp/claude-stderr.log | tr -d '\000' | jq -Rs '.')"
fi

CALLBACK_BODY=$(jq -n \
  --arg sessionId "${SESSION_ID}" \
  --argjson exitCode "${EXIT_CODE}" \
  --arg errorSummary "${ERROR_SUMMARY}" \
  '{sessionId: $sessionId, exitCode: $exitCode, errorSummary: $errorSummary}')

curl -sS --max-time 10 \
  -X POST "${WORKER_URL}/api/sandbox/delegation-callback" \
  -H "Authorization: Bearer ${SANDBOX_AUTH_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "${CALLBACK_BODY}" \
  >/dev/null 2>&1 || echo "WARN: delegation callback failed" >&2

echo "Code Container finished. Session: ${SESSION_ID}"
