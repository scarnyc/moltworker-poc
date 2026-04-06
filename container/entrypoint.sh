#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# OpenClaw Container Entrypoint
#
# Three modes:
# 1. Prompt mode  — prompt file exists → run briefing
# 2. Gateway mode — OPENCLAW_MODE=gateway → run interactive server
# 3. Fallback     — bounded sleep (5 min), then clean exit
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Health check server — the @cloudflare/containers Container class health-checks
# a TCP port after start(). Without a listener, it retries for 8s then throws
# "there is no container instance that can be provided to this durable object".
# This lightweight Node server satisfies the health check on the fallback port (33).
# ---------------------------------------------------------------------------
node -e "require('http').createServer((q,s)=>{s.writeHead(200);s.end('ok')}).listen(33)" &
HEALTH_PID=$!

# ---------------------------------------------------------------------------
# Diagnostic log — capture everything to a debug file for troubleshooting.
# This file is written to R2 via FUSE mount so the Worker can read it.
# ---------------------------------------------------------------------------
DEBUG_LOG="/tmp/container-debug.log"
exec > >(tee -a "$DEBUG_LOG") 2>&1

# ---------------------------------------------------------------------------
# Lifecycle ping — POST lifecycle events to Worker for observability.
# Fires at key milestones so the Worker audit log shows container progress
# even when the container crashes or hangs partway through.
# ---------------------------------------------------------------------------
lifecycle_ping() {
    local phase="$1"
    local detail="${2:-}"
    if [ -n "${WORKER_URL:-}" ] && [ -n "${SANDBOX_AUTH_TOKEN:-}" ] && [ -n "${SESSION_ID:-}" ]; then
        curl -sf -o /dev/null -X POST \
            "${WORKER_URL}/api/sandbox/audit" \
            -H "Authorization: Bearer ${SANDBOX_AUTH_TOKEN}" \
            -H "Content-Type: application/json" \
            -d "{\"requestId\":\"lifecycle-${SESSION_ID}-${phase}\",\"action\":\"lifecycle_${phase}\",\"actor\":\"container\",\"sessionId\":\"${SESSION_ID}\",\"details\":\"${detail}\"}" \
            --max-time 5 2>/dev/null || true
    fi
}

echo "========================================"
echo "OpenClaw container starting..."
echo "  Timestamp:     $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
echo "  SESSION_ID:    ${SESSION_ID:-unset}"
echo "  OPENCLAW_HOME: ${OPENCLAW_HOME:-/root/.openclaw}"
echo "  OPENAI_BASE_URL: ${OPENAI_BASE_URL:-unset}"
echo "  MCP_SERVER_URL:  ${MCP_SERVER_URL:-unset}"
echo "  SANDBOX_AUTH_TOKEN: $([ -n "${SANDBOX_AUTH_TOKEN:-}" ] && echo '[SET]' || echo '[UNSET]')"
echo "  OPENAI_API_KEY:    $([ -n "${OPENAI_API_KEY:-}" ] && echo '[SET]' || echo '[UNSET]')"
echo "  CF_ACCOUNT_ID:     $([ -n "${CF_ACCOUNT_ID:-}" ] && echo '[SET]' || echo '[UNSET]')"
echo "  AWS_ACCESS_KEY_ID: $([ -n "${AWS_ACCESS_KEY_ID:-}" ] && echo '[SET]' || echo '[UNSET]')"
echo "  OTEL_ENDPOINT:     $([ -n "${OTEL_EXPORTER_OTLP_ENDPOINT:-}" ] && echo '[SET]' || echo '[UNSET]')"
echo "  Skills mount:  /root/skills"
echo "  Sessions mount: /root/.sessions"
echo "========================================"

lifecycle_ping "entrypoint_start" "container booting"

# Check OpenClaw is installed
echo "Checking openclaw installation..."
if command -v openclaw &>/dev/null; then
    echo "  OK openclaw found: $(which openclaw)"
    OC_VERSION="$(openclaw --version 2>&1 || echo 'unknown')"
    echo "  Version: ${OC_VERSION}"
    lifecycle_ping "openclaw_version" "openclaw=${OC_VERSION}"
else
    echo "  ERROR: openclaw not found in PATH"
fi

# Check OpenClaw config
echo "Checking openclaw config..."
if [ -f "/root/.openclaw/openclaw.json" ]; then
    echo "  OK /root/.openclaw/openclaw.json exists ($(wc -c < /root/.openclaw/openclaw.json) bytes)"
    # Validate JSON
    if node -e "JSON.parse(require('fs').readFileSync('/root/.openclaw/openclaw.json','utf8'))" 2>/dev/null; then
        echo "  OK JSON is valid"
    else
        echo "  ERROR: JSON parse failed"
        cat /root/.openclaw/openclaw.json
    fi
else
    echo "  ERROR: /root/.openclaw/openclaw.json not found"
    ls -la /root/.openclaw/ 2>/dev/null || echo "  /root/.openclaw/ does not exist"
fi

# ---------------------------------------------------------------------------
# R2 FUSE mounts — backed by Cloudflare R2 via tigrisfs (S3-compatible)
# ---------------------------------------------------------------------------
if [ -n "${CF_ACCOUNT_ID:-}" ] && [ -n "${AWS_ACCESS_KEY_ID:-}" ]; then
    R2_ENDPOINT="https://${CF_ACCOUNT_ID}.r2.cloudflarestorage.com"
    echo "Setting up R2 FUSE mounts (endpoint: ${R2_ENDPOINT})..."

    # Mount skills (read-only)
    mkdir -p /root/skills
    tigrisfs --endpoint "$R2_ENDPOINT" -o ro -f moltworker-skills /root/skills &
    SKILLS_PID=$!

    # Mount sessions (read-write)
    mkdir -p /root/.sessions
    tigrisfs --endpoint "$R2_ENDPOINT" -f moltworker-sessions /root/.sessions &
    SESSIONS_PID=$!

    # Mount OpenClaw workspace (read-write) — persona + memory persistence
    mkdir -p /root/.openclaw/workspace
    # tigrisfs prefix syntax: bucket:prefix mountpoint (NOT --prefix flag)
    tigrisfs --endpoint "$R2_ENDPOINT" -f moltworker-workspace:workspace/ /root/.openclaw/workspace &
    WORKSPACE_PID=$!

    sleep 3  # Empirical delay for tigrisfs FUSE init; verification below checks results

    # Verify tigrisfs processes are still alive
    for pid_var in SKILLS_PID SESSIONS_PID WORKSPACE_PID; do
        pid=${!pid_var}
        if ! kill -0 "$pid" 2>/dev/null; then
            echo "  ERROR tigrisfs process ${pid_var} (PID ${pid}) exited prematurely" >&2
        else
            echo "  OK tigrisfs ${pid_var} (PID ${pid}) running"
        fi
    done

    # Verify mounts — sessions is required for prompt/response I/O
    for mnt in /root/skills /root/.sessions /root/.openclaw/workspace; do
        if mountpoint -q "$mnt" 2>/dev/null; then
            echo "  OK Mounted: $mnt"
            echo "  Files: $(ls "$mnt" 2>/dev/null | head -5 | tr '\n' ' ')"
        else
            echo "  ERROR Mount failed: $mnt" >&2
        fi
    done

    lifecycle_ping "fuse_mounted" "R2 FUSE mounts initialized"

    # Hot-reload openclaw.json from R2 workspace if available (MOL-85).
    # Config uploaded to R2 via `wrangler r2 object put` or sync script before container spawn.
    # 5s retry handles FUSE readdir cache delay. Falls back to Docker image copy.
    CONFIG_SRC="/root/.openclaw/workspace/openclaw.json"
    CONFIG_WAIT=0
    CONFIG_MAX_WAIT=5
    while [ ! -f "$CONFIG_SRC" ] && [ "$CONFIG_WAIT" -lt "$CONFIG_MAX_WAIT" ]; do
        sleep 1
        CONFIG_WAIT=$((CONFIG_WAIT + 1))
    done
    if [ -f "$CONFIG_SRC" ]; then
        # Validate JSON before overwriting — corrupted R2 upload must not replace known-good image copy
        if node -e "JSON.parse(require('fs').readFileSync('$CONFIG_SRC','utf8'))" 2>/dev/null; then
            if cp "$CONFIG_SRC" /root/.openclaw/openclaw.json 2>/dev/null; then
                echo "  OK Config synced from R2 workspace (waited ${CONFIG_WAIT}s)"
            else
                echo "  WARN cp from R2 config failed — keeping image fallback config" >&2
            fi
        else
            echo "  WARN R2 config is malformed JSON — keeping image fallback config" >&2
        fi
    else
        echo "  INFO Using image fallback config (R2 version not found after ${CONFIG_MAX_WAIT}s)"
    fi

    # Sessions mount is critical — container cannot function without it
    if ! mountpoint -q /root/.sessions 2>/dev/null; then
        echo "FATAL: R2 sessions mount failed — container cannot read/write session data" >&2
        mkdir -p "/root/.sessions/sessions/${SESSION_ID:-unknown}/current"
        echo "ERROR: R2 FUSE mount failed for /root/.sessions. Debug log: $(cat $DEBUG_LOG)" > "/root/.sessions/sessions/${SESSION_ID:-unknown}/current/response.md" 2>/dev/null || true
        sleep infinity
    fi
else
    echo "  SKIP R2 FUSE mounts (CF_ACCOUNT_ID or AWS_ACCESS_KEY_ID not set)"
    echo "  Container will operate without R2 access"
fi

# ---------------------------------------------------------------------------
# Git workspace init — version-control the workspace so OpenClaw can diff/revert.
# IMPORTANT: workspace is a FUSE mount backed by R2 — git add/status must stat
# every file via HTTP. Use timeout to prevent blocking the entrypoint if the
# workspace has many files (e.g., hundreds of Obsidian notes).
# ---------------------------------------------------------------------------
if [ "${GIT_ACCESS_TIER:-none}" != "none" ] && command -v git &>/dev/null; then
    WORKSPACE="/root/.openclaw/workspace"
    if [ -d "$WORKSPACE" ] && [ ! -d "$WORKSPACE/.git" ]; then
        echo "Initializing git repo in workspace..."
        git -C "$WORKSPACE" init -b main 2>/dev/null || echo "  WARN: git init failed"
        git -C "$WORKSPACE" config user.name "OpenClaw" 2>/dev/null || echo "  WARN: git config user.name failed"
        git -C "$WORKSPACE" config user.email "openclaw@container.local" 2>/dev/null || echo "  WARN: git config user.email failed"
        # Timeout git add — FUSE-backed workspace may have hundreds of files, each
        # requiring an R2 HTTP round-trip. 15s ceiling prevents blocking the entrypoint.
        timeout 15 git -C "$WORKSPACE" add -A 2>/dev/null || echo "  WARN: git add failed or timed out"
        timeout 10 git -C "$WORKSPACE" commit -m "Initial workspace snapshot" --allow-empty 2>/dev/null || echo "  WARN: git commit failed or timed out"
        echo "  OK workspace git repo initialized"
    elif [ -d "$WORKSPACE/.git" ]; then
        echo "  OK git repo already exists"
    else
        echo "  SKIP workspace git init (workspace dir not found)"
    fi
else
    echo "  SKIP workspace git init (GIT_ACCESS_TIER=${GIT_ACCESS_TIER:-none} or git not installed)"
fi

# Session-scoped paths — R2 key maps to container path via mount at /root/.sessions
SESSION_DIR="/root/.sessions/sessions/${SESSION_ID:-unknown}/current"
PROMPT_FILE="${SESSION_DIR}/prompt.md"
RESPONSE_FILE="${SESSION_DIR}/response.md"

echo "Session paths:"
echo "  SESSION_DIR:   ${SESSION_DIR}"
echo "  PROMPT_FILE:   ${PROMPT_FILE}"
echo "  RESPONSE_FILE: ${RESPONSE_FILE}"

# ---------------------------------------------------------------------------
# SIGTERM trap — defense-in-depth for graceful shutdown.
# The SDK calls onActivityExpired() when sleepAfter expires. Our override
# self-extends while the container is running. SIGTERM arrives when:
# (a) the DO calls this.stop() (max extensions exceeded or container stopped),
# (b) CF platform-level shutdown. Bash subtlety: when waiting on a foreground
# child (openclaw agent), the trap only runs AFTER the child exits — it cannot
# interrupt a stuck openclaw process. The 2h hard cap is the real enforcement.
# ---------------------------------------------------------------------------
CALLBACK_SENT=false

graceful_shutdown() {
    echo "SIGTERM received — attempting graceful shutdown..."
    lifecycle_ping "sigterm_received" "container shutting down"

    # Only send emergency callback if the normal callback wasn't already sent.
    # Prevents duplicate Telegram messages.
    if [ "$CALLBACK_SENT" = "false" ] && [ -n "${WORKER_URL:-}" ] && [ -n "${SESSION_ID:-}" ]; then
        # Upload partial response to R2 if available (fast S3 API, bypasses FUSE)
        if [ -f "${LOCAL_RESPONSE:-}" ] && [ -s "${LOCAL_RESPONSE:-}" ] \
           && [ -n "${CF_ACCOUNT_ID:-}" ] && [ -n "${AWS_ACCESS_KEY_ID:-}" ]; then
            curl -sS -f -X PUT \
                "https://${CF_ACCOUNT_ID}.r2.cloudflarestorage.com/moltworker-sessions/sessions/${SESSION_ID}/current/response.md" \
                -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" \
                --aws-sigv4 "aws:amz:auto:s3" \
                -u "${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}" \
                --data-binary "@${LOCAL_RESPONSE}" --max-time 5 2>/dev/null || echo "WARN: Emergency R2 upload failed" >&2
        fi
        # Send emergency callback with SIGTERM exit code
        curl -sf -o /dev/null -X POST \
            "${WORKER_URL}/api/sandbox/delegation-callback" \
            -H "Authorization: Bearer ${SANDBOX_AUTH_TOKEN}" \
            -H "Content-Type: application/json" \
            -d "{\"sessionId\":\"${SESSION_ID}\",\"exitCode\":143}" \
            --max-time 5 2>/dev/null || echo "WARN: Emergency callback delivery failed" >&2
        CALLBACK_SENT=true
    fi
    exit 143
}
trap graceful_shutdown SIGTERM

# ---------------------------------------------------------------------------
# Mode: Gateway — Control UI server (must run BEFORE agent env validation).
# The gateway only needs OPENCLAW_HOME to find openclaw.json. Session env
# vars (SESSION_ID, OPENAI_BASE_URL, etc.) are optional — gateway mode
# serves the dashboard UI, not an agent session.
# ---------------------------------------------------------------------------
if [ "${OPENCLAW_MODE:-}" = "gateway" ]; then
    echo "========================================"
    echo "GATEWAY MODE — Control UI"
    echo "  OPENCLAW_HOME: ${OPENCLAW_HOME:-/root/.openclaw}"
    echo "========================================"
    lifecycle_ping "gateway_starting" "starting gateway mode"

    DIAG="/tmp/gateway-diag.log"

    # Link Control UI assets — the gateway looks at the package's dist/ directory,
    # which may differ from the global npm install path. Try multiple locations.
    OC_PKG_DIR=$(npm root -g)/openclaw
    OC_HOME="${OPENCLAW_HOME:-/root/.openclaw}"
    {
        echo "=== Asset discovery ==="
        echo "OC_PKG_DIR: $OC_PKG_DIR"
        echo "OC_HOME: $OC_HOME"

        # Check where assets exist
        if [ -d "$OC_PKG_DIR/dist/control-ui" ]; then
            echo "Assets found at: $OC_PKG_DIR/dist/control-ui"
            ls "$OC_PKG_DIR/dist/control-ui/" | head -5
        else
            echo "NO assets at: $OC_PKG_DIR/dist/control-ui"
        fi

        # Symlink assets to OPENCLAW_HOME so the gateway can find them
        mkdir -p "$OC_HOME/dist"
        if [ -d "$OC_PKG_DIR/dist/control-ui" ] && [ ! -e "$OC_HOME/dist/control-ui" ]; then
            ln -s "$OC_PKG_DIR/dist/control-ui" "$OC_HOME/dist/control-ui"
            echo "Symlinked: $OC_HOME/dist/control-ui -> $OC_PKG_DIR/dist/control-ui"
        fi

        # Also try the state dir
        if [ -d "$OC_PKG_DIR/dist/control-ui" ] && [ ! -e "$OC_PKG_DIR/../.openclaw/dist/control-ui" ]; then
            # Some versions look relative to the binary's __dirname
            echo "Checking __dirname resolve..."
            OC_BIN=$(which openclaw 2>/dev/null)
            if [ -n "$OC_BIN" ]; then
                OC_REAL=$(readlink -f "$OC_BIN" 2>/dev/null || echo "$OC_BIN")
                echo "openclaw binary: $OC_REAL"
            fi
        fi

        echo ""
        echo "=== openclaw.json gateway section ==="
        node -e "const c=JSON.parse(require('fs').readFileSync('$OC_HOME/openclaw.json','utf8')); console.log(JSON.stringify(c.gateway,null,2))" 2>&1 || echo "(failed)"
    } > "$DIAG" 2>&1

    # Upload discovery log to R2 (before starting gateway — in case it crashes)
    if [ -n "${CF_ACCOUNT_ID:-}" ] && [ -n "${AWS_ACCESS_KEY_ID:-}" ] && [ -n "${AWS_SECRET_ACCESS_KEY:-}" ]; then
        R2_ENDPOINT="https://${CF_ACCOUNT_ID}.r2.cloudflarestorage.com"
        curl -sS -f -X PUT \
            "${R2_ENDPOINT}/moltworker-sessions/sessions/control/current/gateway-diag.log" \
            -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" \
            --aws-sigv4 "aws:amz:auto:s3" \
            -u "${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}" \
            --data-binary "@${DIAG}" --max-time 10 2>/dev/null && \
            echo "Discovery log uploaded to R2" || echo "R2 upload failed"
    fi

    cat "$DIAG"

    # Start the gateway as a BACKGROUND process — do NOT use exec.
    # exec would kill the port 33 health check listener. Keeping it alive
    # ensures the container SDK health check succeeds. The proxy retries
    # until port 18789 (gateway) is ready.
    echo "Starting openclaw gateway in background..."
    set +e
    openclaw gateway > /tmp/gateway-stdout.log 2> /tmp/gateway-stderr.log &
    GATEWAY_PID=$!
    echo "  Gateway PID: $GATEWAY_PID"

    # Wait for gateway or exit
    wait $GATEWAY_PID
    GW_EXIT=$?
    echo "Gateway exited with code $GW_EXIT"

    # Upload gateway logs
    if [ -n "${CF_ACCOUNT_ID:-}" ] && [ -n "${AWS_ACCESS_KEY_ID:-}" ] && [ -n "${AWS_SECRET_ACCESS_KEY:-}" ]; then
        for logfile in gateway-stdout.log gateway-stderr.log; do
            if [ -f "/tmp/$logfile" ] && [ -s "/tmp/$logfile" ]; then
                curl -sS -f -X PUT \
                    "${R2_ENDPOINT}/moltworker-sessions/sessions/control/current/$logfile" \
                    -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" \
                    --aws-sigv4 "aws:amz:auto:s3" \
                    -u "${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}" \
                    --data-binary "@/tmp/$logfile" --max-time 10 2>/dev/null && \
                    echo "  $logfile uploaded" || echo "  $logfile upload failed"
            fi
        done
    fi

    lifecycle_ping "gateway_finished" "exit_code=$GW_EXIT"
    sleep 30
    exit $GW_EXIT
fi

# Validate required env vars for OpenClaw-driven modes (agent mode only)
MISSING=""
for var in OPENAI_BASE_URL MCP_SERVER_URL SANDBOX_AUTH_TOKEN OPENAI_API_KEY WORKER_URL SESSION_ID; do
    if [ -z "${!var:-}" ]; then
        MISSING="${MISSING} ${var}"
    fi
done

if [ -n "$MISSING" ]; then
    echo "FATAL: Missing required env vars:${MISSING}" >&2
    mkdir -p "${SESSION_DIR}"
    echo "ERROR: Container misconfigured — missing env vars:${MISSING}" > "$RESPONSE_FILE"
    # Also write debug log
    echo "" >> "$RESPONSE_FILE"
    echo "--- Debug Log ---" >> "$RESPONSE_FILE"
    cat "$DEBUG_LOG" >> "$RESPONSE_FILE" 2>/dev/null || true
    sleep infinity
fi

# Check if prompt file exists — FUSE mount may have stale directory cache,
# so retry for up to 30s. The Worker writes prompt.md via R2 API before
# spawning the container, but FUSE readdir caching can delay visibility.
echo "Checking for prompt file..."
PROMPT_WAIT=0
PROMPT_MAX_WAIT=30
while [ ! -f "$PROMPT_FILE" ] && [ "$PROMPT_WAIT" -lt "$PROMPT_MAX_WAIT" ]; do
    if [ "$PROMPT_WAIT" -eq 0 ]; then
        if [ -d "$SESSION_DIR" ]; then
            echo "  Session dir exists. Contents: $(ls -la "$SESSION_DIR" 2>/dev/null)"
        else
            echo "  Session dir does not exist yet: ${SESSION_DIR}"
        fi
    fi
    echo "  Waiting for prompt file... (${PROMPT_WAIT}s/${PROMPT_MAX_WAIT}s)"
    sleep 2
    PROMPT_WAIT=$((PROMPT_WAIT + 2))
done

if [ -f "$PROMPT_FILE" ]; then
    echo "  Found prompt after ${PROMPT_WAIT}s"
fi

# Mode 1: Prompt file exists — run non-interactive briefing
if [ -f "$PROMPT_FILE" ]; then
    echo "Found prompt at ${PROMPT_FILE}"
    echo "  Content: $(cat "$PROMPT_FILE" | head -5)"
    PROMPT_CONTENT=$(cat "$PROMPT_FILE")

    # Reset PROGRESS.md for non-briefing sessions to prevent stale briefing
    # progress from leaking into timeout fallbacks (session isolation)
    PROGRESS_FILE="/root/.openclaw/workspace/PROGRESS.md"
    if echo "$PROMPT_CONTENT" | head -3 | grep -q "^ad-hoc"; then
        echo -e "# Task Progress\n\nNo active task." > "$PROGRESS_FILE" 2>/dev/null || true
    fi

    lifecycle_ping "openclaw_starting" "prompt found, launching agent"

    # Set prompt-mode marker for local-tools.js mode detection (MOL-86).
    # Written to /tmp/ (tmpfs, not persisted). In gateway mode, this file
    # is never created — local-tools.js treats missing marker as gateway
    # mode for backward compatibility.
    echo "prompt" > /tmp/openclaw_mode

    echo "Running OpenClaw agent..."
    echo "  OPENCLAW_LOG_LEVEL: ${OPENCLAW_LOG_LEVEL:-info}"

    # Run openclaw with verbose logging
    export OPENCLAW_LOG_LEVEL="${OPENCLAW_LOG_LEVEL:-debug}"

    # openclaw agent --message runs a single agent turn
    # stdout = agent response (clean text for Telegram)
    # stderr = debug logs (saved separately, NOT in response.md)
    # grep -v filters OpenClaw diagnostic JSON lines that leak to stdout
    # Write to local temp first, then atomic copy to FUSE mount — piping
    # directly to FUSE causes incremental writes that sync as empty/partial.
    STDERR_LOG="${SESSION_DIR}/stderr.log"
    LOCAL_STDERR="/tmp/stderr_capture.log"
    LOCAL_RESPONSE="/tmp/response_clean.md"
    # Disable set -e for the openclaw pipeline — we need to capture the exit code
    # and run error handling + diagnostic upload even when openclaw crashes.
    # set -euo pipefail would kill the entire entrypoint on non-zero exit.
    set +e
    openclaw agent --message "$PROMPT_CONTENT" --local --session-id "$SESSION_ID" \
        2> >(tee "$LOCAL_STDERR" > "$STDERR_LOG") | grep -v '^{"time":' | grep -v '^{"level":' > "$LOCAL_RESPONSE"
    exit_code=${PIPESTATUS[0]}

    lifecycle_ping "openclaw_finished" "exit_code=${exit_code}"

    if [ "$exit_code" -ne 0 ]; then
        echo "OpenClaw exited with code ${exit_code}" >&2
        # Include stderr summary in response for remote diagnosis
        {
            echo "OpenClaw exit code ${exit_code}"
            echo ""
            STDERR_CONTENT=$(tail -20 "$LOCAL_STDERR" 2>/dev/null || echo "(no stderr)")
            if [ -n "$STDERR_CONTENT" ] && [ "$STDERR_CONTENT" != "(no stderr)" ]; then
                echo "$STDERR_CONTENT"
            else
                echo "No stderr output. Check container logs."
            fi
        } > /tmp/diag_response.md
        cp /tmp/diag_response.md "$LOCAL_RESPONSE"
    else
        echo "Briefing complete — response written to ${RESPONSE_FILE}"
        echo "  Response size: $(wc -c < "$LOCAL_RESPONSE" 2>/dev/null || echo 'unknown') bytes"

        # Check for empty response or timeout marker
        RESPONSE_CONTENT=""
        if [ -s "$LOCAL_RESPONSE" ]; then
            RESPONSE_CONTENT=$(cat "$LOCAL_RESPONSE")
        fi

        # Detect timeout marker or empty response.
        # Use exact prefix match with length guard (< 50 chars) to avoid false positives
        # on legitimate multi-line responses that happen to contain the phrase.
        IS_TIMEOUT_MARKER=false
        if [ -z "$RESPONSE_CONTENT" ]; then
            IS_TIMEOUT_MARKER=true
        elif [ "${#RESPONSE_CONTENT}" -lt 50 ] && echo "$RESPONSE_CONTENT" | head -1 | grep -q "^No reply from agent"; then
            IS_TIMEOUT_MARKER=true
        fi

        if [ "$IS_TIMEOUT_MARKER" = true ]; then
            # Check for PROGRESS.md checkpoint — but skip if it still has the default template
            PROGRESS_FILE="/root/.openclaw/workspace/PROGRESS.md"
            PROGRESS_HAS_CONTENT=false
            if [ -f "$PROGRESS_FILE" ] && [ -s "$PROGRESS_FILE" ]; then
                # Only use PROGRESS.md if OC actually wrote progress (not the default template)
                if ! grep -q "^No active task" "$PROGRESS_FILE"; then
                    PROGRESS_HAS_CONTENT=true
                fi
            fi

            if [ "$PROGRESS_HAS_CONTENT" = true ]; then
                # Use PROGRESS.md as the response — gives user partial progress
                {
                    echo "Task did not complete within the time limit. Here's what was accomplished:"
                    echo ""
                    cat "$PROGRESS_FILE"
                } > "$LOCAL_RESPONSE"
            elif [ -z "$RESPONSE_CONTENT" ]; then
                echo "Agent processed the request but produced no visible output." > "$LOCAL_RESPONSE"
            fi
            # If RESPONSE_CONTENT was "No reply from agent." and no meaningful PROGRESS.md,
            # let it pass through to delegation-callback which has its own catch (Part 2)
        fi
    fi

    # Copy final response to FUSE mount (after all fallback logic has run)
    cp "$LOCAL_RESPONSE" "$RESPONSE_FILE" 2>/dev/null || echo "WARN: cp to FUSE response file failed" >&2

    # ---------------------------------------------------------------------------
    # Upload debug log + stderr directly to R2 via S3 API (bypasses FUSE sync)
    # This ensures diagnostic data persists even if container is destroyed quickly.
    # ---------------------------------------------------------------------------
    if [ -n "${CF_ACCOUNT_ID:-}" ] && [ -n "${AWS_ACCESS_KEY_ID:-}" ] && [ -n "${AWS_SECRET_ACCESS_KEY:-}" ]; then
        R2_ENDPOINT="https://${CF_ACCOUNT_ID}.r2.cloudflarestorage.com"
        echo "Uploading diagnostic logs to R2..."

        # Helper: upload a file to R2 via S3 API with error visibility.
        # -sS = silent (no progress bar) but show errors on stderr.
        # -f  = fail with non-zero exit on HTTP errors (4xx/5xx).
        r2_upload() {
            local key="$1" file="$2" label="$3"
            local output
            output=$(curl -sS -f -X PUT \
                "${R2_ENDPOINT}/moltworker-sessions/sessions/${SESSION_ID}/current/${key}" \
                -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" \
                --aws-sigv4 "aws:amz:auto:s3" \
                -u "${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}" \
                --data-binary "@${file}" 2>&1) && \
                echo "  OK ${label} uploaded directly" || \
                echo "  ERROR ${label} upload failed (exit $?): ${output}" >&2
        }

        # Upload response directly to R2 (bypasses FUSE sync — ensures response
        # appears in R2 even if tigrisfs fails or delays)
        RESPONSE_TO_UPLOAD=""
        if [ -f "$LOCAL_RESPONSE" ] && [ -s "$LOCAL_RESPONSE" ]; then
            RESPONSE_TO_UPLOAD="$LOCAL_RESPONSE"
        elif [ -f "/tmp/diag_response.md" ] && [ -s "/tmp/diag_response.md" ]; then
            RESPONSE_TO_UPLOAD="/tmp/diag_response.md"
        fi
        if [ -n "$RESPONSE_TO_UPLOAD" ]; then
            r2_upload "response.md" "$RESPONSE_TO_UPLOAD" "response.md"
        fi
        # Upload debug log
        if [ -f "$DEBUG_LOG" ]; then
            r2_upload "debug.log" "$DEBUG_LOG" "debug.log"
        fi
        # Upload stderr log (OpenClaw's diagnostic output)
        if [ -f "/tmp/stderr_capture.log" ]; then
            r2_upload "stderr.log" "/tmp/stderr_capture.log" "stderr.log"
        fi
        # Also upload the stderr from FUSE path if it exists
        if [ -f "$STDERR_LOG" ]; then
            r2_upload "stderr-fuse.log" "$STDERR_LOG" "stderr-fuse.log"
        fi
    fi

    # ---------------------------------------------------------------------------
    # Prepare error context for callback payload
    # ---------------------------------------------------------------------------
    ERROR_SUMMARY=""
    if [ "$exit_code" -ne 0 ] && [ -f "/tmp/stderr_capture.log" ]; then
        # First 500 chars of stderr, JSON-escaped (replace newlines, quotes, backslashes)
        ERROR_SUMMARY=$(head -c 500 /tmp/stderr_capture.log | sed 's/\\/\\\\/g; s/"/\\"/g; s/\t/\\t/g' | tr '\n' ' ')
    fi

    # ---------------------------------------------------------------------------
    # Capture workspace git diff for post-edit validation (proactive agency).
    # The Worker validates behavioral file edits via LLM in the callback handler.
    # Timeout prevents blocking if FUSE stat is slow; empty diff is safe default.
    # ---------------------------------------------------------------------------
    WORKSPACE_DIFF=""
    if [ -d "/root/.openclaw/workspace/.git" ]; then
        WORKSPACE_DIFF=$(cd /root/.openclaw/workspace && timeout 10 git diff HEAD 2>/dev/null || echo "")
    fi

    # ---------------------------------------------------------------------------
    # Build callback JSON payload. python3 handles JSON-escaping for diff and
    # error summary — shell quoting alone cannot safely escape arbitrary content.
    # ---------------------------------------------------------------------------
    CALLBACK_PAYLOAD=$(SESSION_ID="$SESSION_ID" EXIT_CODE="${exit_code:-0}" \
        ERROR_SUMMARY="${ERROR_SUMMARY}" python3 -c "
import json, sys, os
payload = {
    'sessionId': os.environ['SESSION_ID'],
    'exitCode': int(os.environ.get('EXIT_CODE', '0')),
}
error_summary = os.environ.get('ERROR_SUMMARY', '')
if error_summary:
    payload['errorSummary'] = error_summary
# Read workspace diff from stdin to avoid shell quoting issues
diff_content = sys.stdin.read()
if diff_content.strip():
    payload['workspaceDiff'] = diff_content
print(json.dumps(payload))
" <<< "$WORKSPACE_DIFF" 2>>/tmp/container-debug.log || {
        echo "WARN: Python payload builder failed — falling back to minimal payload" >&2
        echo "{\"sessionId\":\"${SESSION_ID}\",\"exitCode\":${exit_code:-0}}"
    })

    # ---------------------------------------------------------------------------
    # Notify Worker that response is ready — push-based delivery replaces
    # the old polling pattern which was killed by waitUntil() time limits.
    # ---------------------------------------------------------------------------
    if [ -n "${WORKER_URL:-}" ] && [ -n "${SANDBOX_AUTH_TOKEN:-}" ] && [ -n "${SESSION_ID:-}" ]; then
        echo "Sending delegation callback to Worker..."
        HTTP_CODE=$(curl -sf -o /dev/null -w "%{http_code}" -X POST \
            "${WORKER_URL}/api/sandbox/delegation-callback" \
            -H "Authorization: Bearer ${SANDBOX_AUTH_TOKEN}" \
            -H "Content-Type: application/json" \
            -d "$CALLBACK_PAYLOAD" \
            --max-time 30 || echo "000")
        if [ "$HTTP_CODE" = "200" ]; then
            echo "  OK callback delivered (HTTP ${HTTP_CODE})"
            CALLBACK_SENT=true
        else
            echo "  WARN callback failed (HTTP ${HTTP_CODE}) — response still in R2 for manual retrieval"
            # Retry once after 5 seconds
            sleep 5
            RETRY_CODE=$(curl -sf -o /dev/null -w "%{http_code}" -X POST \
                "${WORKER_URL}/api/sandbox/delegation-callback" \
                -H "Authorization: Bearer ${SANDBOX_AUTH_TOKEN}" \
                -H "Content-Type: application/json" \
                -d "$CALLBACK_PAYLOAD" \
                --max-time 30 || echo "000")
            if [ "$RETRY_CODE" = "200" ]; then
                echo "  OK callback retry succeeded (HTTP ${RETRY_CODE})"
                CALLBACK_SENT=true
            else
                echo "  WARN callback retry also failed (HTTP ${RETRY_CODE})"
            fi
        fi
    else
        echo "ERROR: Cannot send delegation callback — WORKER_URL=${WORKER_URL:+set}${WORKER_URL:-unset}, SANDBOX_AUTH_TOKEN=${SANDBOX_AUTH_TOKEN:+set}${SANDBOX_AUTH_TOKEN:-unset}, SESSION_ID=${SESSION_ID:+set}${SESSION_ID:-unset}" >&2
    fi

    set -e
    # Bounded exit: response already uploaded to R2 via S3 API (line 399) and
    # callback already sent (line 465). 60s grace period for FUSE sync.
    # onActivityExpired() override cleans up the DO after container exits.
    echo "Work complete — exiting in 60s to allow R2 sync"
    sleep 60
    exit 0
fi

# (Gateway mode moved above env validation — this block intentionally removed)

# Mode 3: Fallback — Worker-driven mode
echo "No prompt file found, not in gateway mode."
echo "Container ready — waiting for Worker commands..."

# Write debug info to response so Worker can see what happened
mkdir -p "${SESSION_DIR}"
{
    echo "Container started but no prompt file found."
    echo ""
    echo "--- Debug Log ---"
    cat "$DEBUG_LOG" 2>/dev/null || true
} > "$RESPONSE_FILE"

# Bounded exit: 5 min for debugging, then clean exit.
# onActivityExpired() override cleans up the DO after container exits.
echo "Fallback mode — exiting in 300s"
sleep 300
exit 0
# cache-bust: 1774615151
