# Code & Git Tools

## delegate_code_task
Delegate a coding task to Claude Code (runs in separate container).
**Input:** command (string — the task description)
**Policy:** ask (requires HITL confirmation)
**Timeout:** 120s

## git_push
Push committed changes to GitHub via Git Data API (non-force).
**Input:** repo (string), branch (string), message (string)
**Policy:** ask (requires HITL confirmation, blocks main/master/production branches)

### Tips
- Local git operations (status, log, diff, add, commit) use container_git (local MCP tool)
- Network git (push/pull/fetch/clone) blocked at container — push goes through Worker
- Always commit locally before pushing

## container_openclaw_cli
Execute approved OpenClaw CLI diagnostic commands. Requires human approval via Telegram before execution.
**Input:** command (string — exact command from allowlist)
**Policy:** ask (Worker-mediated Telegram HITL — blocks up to 65s during approval)

### Available commands

**Standalone (work in prompt mode):**
- `openclaw doctor` — config health check
- `openclaw doctor --fix` — auto-repair config issues
- `openclaw config validate` — validate config schema
- `openclaw config get diagnostics` — show diagnostics config
- `openclaw config get tools` — show tools config
- `openclaw config get models` — show models config
- `openclaw security audit` — security scan (config-only)
- `openclaw skills list` — list available skills
- `openclaw skills check` — skill readiness check
- `openclaw models list` — list configured models
- `openclaw models status` — model auth status
- `openclaw plugins list` — list installed plugins

**Gateway-dependent (only in gateway mode — return error in prompt mode):**
- `openclaw security audit --deep` — deep audit with live gateway probe
- `openclaw security audit --deep --json` — deep audit (JSON output)
- `openclaw status` — runtime status
- `openclaw gateway status` — gateway health

### Tips
- All commands (standalone and gateway-dependent) require Telegram HITL approval — blocks up to 65s during poll
- If approval times out, re-submit the command
- Gateway-dependent commands return an immediate error in prompt mode (instead of hanging)
- Use `openclaw doctor` or `openclaw security audit` (no --deep) for prompt-mode diagnostics
- Output is credential-filtered before returning

## container_web_crawl
Crawl a web page using Crawl4AI + Browserbase anti-detection browser. Requires human approval via Telegram before execution.
**Input:** url (string), mode (string — markdown|css_selector|regex|llm), css_schema (object, for css_selector mode), regex_patterns (dict, for regex mode), llm_instruction (string, for llm mode), wait_for (string — CSS selector to wait for), page_timeout_ms (number, default 30000)
**Policy:** ask (Worker-mediated Telegram HITL — blocks up to 65s during approval)
**Timeout:** 120s

### Extraction modes
- **markdown** (default) — returns page content as clean markdown
- **css_selector** — extracts structured data using CSS selectors (requires css_schema)
- **regex** — extracts data using regex patterns (requires regex_patterns as `{label: pattern}` dict)
- **llm** — uses LLM to extract content per instruction (requires llm_instruction, routes through Worker LLM proxy)

### Tips
- URL is SSRF-validated by the Worker before approval — private IPs, metadata endpoints, and exfiltration domains are blocked
- Output is credential-filtered and truncated to 256KB
- Browserbase provides anti-detection browser sessions (no local Chromium needed)
- For repeated crawls across many targets, consider batch_web_action instead
