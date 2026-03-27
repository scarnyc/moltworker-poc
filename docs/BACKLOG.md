# Active

## v.2  (Deploy)
- [x] Onboard OC sys prompt and set preferences + config + reasoning + hooks etc.
- [x] Create guide to make it more intuitive and user friendly
- [x] Clean up & rotate API keys - set for Anthropic + Gemini
- [x] Vectorize index not initialized (semantic memory is dead code)
- [x] Switch Worker proxy to OpenAI's /v1/responses API + re-enable adaptive thinking
- [x] Enhance container ack: "🏛️ On it, Chief."
- [x] Investigate the LLM proxy / Responses API issue in a new session
- [x] Improve logging: what we DON'T have: the actual OpenClaw error output. The stderr.log was written to the FUSE mount but also didn't sync before container destruction. We can't see whether it's a config validation crash or something else
- [x] Allow: ["group:fs"] / fs.workspaceOnly 
- [x] Remove the "On it Chief" container msg - just talk to openclaw
- [x] Fix directory workspace listing tool
- [x] Typing or thinking indicator 
- [x] Briefing returns in markdown - strip out all formatting
- [x] Granola is erroring out
- [x] Fix JIRA issue - Jira search tool is failing with a server-side 500
- [x] Shared calendar issue
- [x] Ensure the scheduled briefing cron job works
- [x] Reduce command channel attack vectors (ie. email is not a command channel - telegram is a command channel)
- [x] Check if the shared memory store is actually working.
- [x] Moltworkers CF architecture is fire and forget, OC doesn’t respond to all messages: "Sorry, something went wrong processing your request. Please try again." - how do we enable true multi-turn conversations with session persistence in OC? "I’m missing the bit right before this on my side. What do you want me to go ahead with?"
- [x] Browser-eval is read only and should not require HITL | Telegram HITL confirmation flow works on all requests — moved browser_evaluate + browser_screenshot to `allow` (all 7 browser tools now consistent; Invariant #13 injection scanner remains active)
- [x] Provide OC with git access
- [x] Update truncation in OC workspace prompt files: `claude --resume "browser-tool-policy-consistency"``/Users/wills_mac_mini/Will's Vault/Moltworkers CF/Telegram 400 Error.md`"-User:sign me up for all the newsletters in newsletters.json - sign up my email address  
-OC:Sorry, something went wrong processing your request. Please try again." The issue is likely response text exceeding Telegram's 4096 character limit. The callback sends safeResponse directly without length checking. Confirmed — no length check before sending to Telegram. Line 164 sends safeResponse directly regardless of length. Telegram's sendMessage API rejects messages over 4096 characters with 400 Bad Request
- [x] Clarify the purpose of tasks | Task tools — These are custom Worker MCP tools backed by D1 (not OC’s built-in task system). They were built as part of the moltworker Worker MCP server — src/tools/create-task.ts, etc. They store tasks in the D1 database
- [x] Verify obsidian notes script is being loaded
- [x] Granola auth keeps failing
- [x] Enable compaction and context pruning in OC | `claude --resume "context-engineering-openclaw"`
- [x] Perform a memory purge and workspace reset
- [x] Update TASKS.md with the most recent priorities

## v.3
- [x] Should openclaw have commit + push access for its container workspace?
- [ ] Steal tips from claude code (planning tool, planning and explore agents, programmatic tool calling, tool search and fine-grained tool streaming): https://platform.claude.com/docs/en/agents-and-tools/tool-use/manage-tool-context
- [ ] Context management techniques - are tools_full.md agents_full.md really the write approach or should we create separate tool files?
- [ ] Enable a mock server for dev env with miniflare `/Users/wills_mac_mini/Will's Vault/Moltworkers CF/Separate Dev env with Miniflare.md`
- [ ] Prevent OC from unapproved self-extensions and downloading skills on its own
- [ ] Adapt all anthropic skills currently being used in CC for OC
- [ ] Download top openclaw skills from clawdhub
- [ ] Research and apply intelligent reasoning optimization across all model providers
- [ ] Claude Code delegation handler + integration and heartbeats for coding tasks via  | Enhanced Claude Code delegation (future — high effort). For actual code/dev work, evolve delegate_code_task or wire up. Claude Code as a tool. This is already partially built and gated behind HITL. Defer this to a later design.
- [ ] High Impact, High Effort (Future Waves — Architecture Only): 
R9. Worker-Side Tool Result Summarization:
- For results >4K tokens, Worker calls Gemini Flash Lite to summarize before returning to OC
- Opt-in per tool via summarizable: boolean on ToolDefinition
- Cache summaries in KV (same query within 1 hour)
- New file: src/services/tool-summarizer.ts
R10. Skill-Scoped Context Profiles:
- Extend SkillMetadata with contextProfile listing which workspace files to load
- Scheduled briefings load everything; simple Telegram queries load minimal
- Message intent classification for ad-hoc sessions
R11. Context Pressure Signaling:
- Worker tracks cumulative token usage per session (from LLM proxy response usage fields)
- When approaching 70% of context window, inject system message prompting memory flush
- Store in KV: session:{sessionId}:context_usage
R12. Persistent OC Process (Gateway Mode):
- Use existing entrypoint Mode 2 stub (OPENCLAW_MODE=gateway)
- Container stays alive, Worker sends messages via HTTP to running OC
- Eliminates cold-start, enables natural multi-turn compaction
- Requires DO-based sticky addressing, session multiplexing, health checks

## v.4 (Deploy)

- [ ] Cherry pick OpenShell and OpenFang's security patterns (default-deny networking, binary-scoped policies, L7 egress inspection): `/Users/wills_mac_mini/Will's Vault/Moltworkers CF/OpenShell Patterns worth stealing.md` | steal best security patterns from rampart, OC'S security settings, ironclaw, clawsec, VirusTotal, carapace, Cisco OSS scanner, nanoclaw, etc
- [ ] Consider project-based workspace structure
- [ ] Research gateway providers w/ E2E encryption (whatsapp + slack)
- [ ] Audit current set of security settings & and make sure that they're working as expected
- [ ] Audit API security per Byte Byte Go: https://mail.google.com/mail/u/0/?tab=rm&ogbl#inbox/FMfcgzQgKvMgkmJlBVCNWkKVdgJtjhXr
- [ ] Audit CF set-up to get recommendations for security (zero trust, WAF, load balancing, guardrails, DLP, etc.) - make sure auth works and we have zero trust enabled
- [ ] Create an adversarial pen test agent with CF workers - have it scan for vulnerabilities and delegate, open up issues in GH and delegate coding tasks to Claude Code to fix vulnerabilities and issues
- [ ] Create guide to make it more intuitive and user friendly
- [ ] Create state machine diagram and explain how the platform works            
- [ ] Pen test, JWT, OWASP Top 10, CF config scan and recommendations

## v.5 (Deploy)
- [ ] SSH into claude code via android app (set up remote access)
- [ ] Write-action HITL via ag-ui — replace TUI confirmation with rich ag-ui frontend
- [ ] In place of Promptfoo (next bullet) enable opentelemetry endpoint on CF: https://developers.cloudflare.com/ai-gateway/observability/otel-integration/ | OpenClaw has native OTel export via the diagnostics-otel plugin — this maps directly to CF's AI Gateway OTel integration (v.5 backlog item). For v.2, JSONL file logging with redaction covers observability. The gateway lock uses OS-level TCP binding (no stale lock files) — perfect for CF containers where one container = one instance.
- [ ] Promptfoo for evals and red teaming (pen testing, adversarial attacks): https://github.com/promptfoo/promptfoo
- [ ] Decide if Posthog is still needed for app analytics or whether we should use CF: https://posthog.com/
- [ ] Rename resources from moltworker -> achilles: Important: Use a custom domain that's already owned to enable cloudflare WAF as described in detail here:`/Users/wills_mac_mini/Will's Vault/Moltworkers CF/WAF & Custom Domains.md` | Changing name in wrangler.toml creates a new worker on deploy. Secrets must be re-set, Telegram webhook re-pointed, and the old worker deleted | In CF dashboard (or via API): create AI Gateway named achilles | The D1 database (`moltworker-db`) and R2 buckets (`moltworker-storage`, etc.) also have 'moltworker' in their names. These can't be renamed without recreating + migrating data
- [ ] Pen test, JWT, OWASP Top 10, CF config scan and recommendations

## v.6 (Deploy)
- [ ] Browserbase, Stagehand and Actionbook for Web Browsing
- [ ] Wire new job hunter agent, using job-hunter for inspiration; but make sure it's able to adapt and reflect (to avoid issues we experienced with CC's job-hunter) expand to messaging and referrals on LinkedIn, and using the Indeed MCP and greenhouse job search
- [ ] Decide the fate of the Anthropic Max account vs. ChatGPT Codex
- [ ] Add Google Model Armor
- [ ] CF worker pen test agent
- [ ] Add OCR image processing (via Gemini or Deepseek OCR hosted locally)
- [ ] Make sure OC can recieve attachements via telegram
- [ ] Look into Claude codes new auto dream and auto memory features for OC
- [ ] Pen test, JWT, OWASP Top 10, CF config scan and recommendations

## v.7
- [ ] A2A for multi-agent / sub-agent orchestration
- [ ] Evaluate Plano Arch-router for LLM-based model orchestration: `/Users/wills_mac_mini/Will's Vault/Moltworkers CF/Plano Model Orchestration.md`
- [ ] Wire new social media agent starting with LinkedIn and Substack
- [ ] Wire new AI newsletter and briefing agent
- [ ] CopilotKit integration — dedicated chatbot use case + AI learning prototype; ag-ui evaluation for MCP app integration
- [ ] Browser is headless / consider headed browser for most tasks
- [ ] Wire new Financial agent for expense management, budgeting and retirement planning using retirement planner for inspiration
- [ ] UCP integration — unified commerce protocol with x402 & Stripe MCP tools for shopping
- [ ] Pen test, JWT, OWASP Top 10, CF config scan and recommendations

## v.8 (Deploy)
- [ ] Build support for Claude API, Langchain, Pydantic, and Responses API
- [ ] Build for CF workers support
- [ ] Build for OSS (HF), deepseek, qwen and kimi as the top models
- [ ] Paperclip: Open-source orchestration for zero-human companies | https://github.com/paperclipai/paperclip
- [ ] Add OpenAI content moderation API
- [ ] Build rampart-style LLM-based classification via workers: https://github.com/peg/rampart | Pattern matching handles 95%+ of decisions instantly. The optional rampart-verify sidecar adds LLM-based classification for ambiguous commands. All decisions go to a hash-chained audit trail.
- [ ] Enable DLP in CF (requires upgrade of zero trust account)
- [ ] Explore SSH into mac mini for desktop tasks
- [ ] Pen test, JWT, OWASP Top 10, CF config scan and recommendations


# Done

## v.0
- [x] Complete remaining gaps for productivity hub and schedule job (Wave 7 — skill enrichment, infra scripts)
- [x] Pen test, JWT, OWASP Top 10 (Wave 7 — JWT middleware on admin routes, OWASP assessment tests, pen test cases)
- [x] PII hardening + remaining invariants (Wave 7 — 5 new security modules, all 12 invariants enforced)
- [x] Steal security patterns from security article (Wave 7 — entropy detection, credential scope, skill integrity, timeouts, size caps, HITL enrichment)
- [x] Migrate Identity.md to openclaw's workspace in CF bucket (Wave 7 — added to setup-cloudflare.sh)
- [x] cron job on your Mac Mini that uploads changed notes to R2 (Wave 7 — sync-obsidian-to-r2.sh + launchd plist)
- [x] v0 State Machine diagram & quick start guide (Wave 7 — docs/state-machine-v0.md + docs/QUICKSTART.md)

## v.1
- [x] Plano model routing (https://github.com/katanemo/plano) with prompt caching — GPT latest + fallbacks to Claude Opus, Gemini Flash Lite 3.1; reference [Claude chat 1](https://claude.ai/share/d7e9dbba-dec4-4f28-a3b7-b9920b76bd10), [Claude chat 2](https://claude.ai/share/c67fb5e7-eb4b-4356-be0e-d7ce66dd359c), [OpenAI model docs](https://developers.openai.com/api/docs/guides/latest-model) 
- [x] LT Memory via sqlite-vec https://githcom/asg017/sqlite-vec & 3-tier memory system (Peter Yang)
- [x] Install Playwright CLI, Browserbase and Actionbook for Web Browsing