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

## v.2 (Deploy)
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
- [x] Moltworkers CF architecture is fire and forget, OC doesn't respond to all messages: "Sorry, something went wrong processing your request. Please try again." - how do we enable true multi-turn conversations with session persistence in OC? "I'm missing the bit right before this on my side. What do you want me to go ahead with?"
- [x] Browser-eval is read only and should not require HITL | Telegram HITL confirmation flow works on all requests — moved browser_evaluate + browser_screenshot to `allow` (all 7 browser tools now consistent; Invariant #13 injection scanner remains active)
- [x] Provide OC with git access
- [x] Update truncation in OC workspace prompt files: `claude --resume "browser-tool-policy-consistency"``/Users/wills_mac_mini/Will's Vault/Moltworkers CF/Telegram 400 Error.md`"-User:sign me up for all the newsletters in newsletters.json - sign up my email address
-OC:Sorry, something went wrong processing your request. Please try again." The issue is likely response text exceeding Telegram's 4096 character limit. The callback sends safeResponse directly without length checking. Confirmed — no length check before sending to Telegram. Line 164 sends safeResponse directly regardless of length. Telegram's sendMessage API rejects messages over 4096 characters with 400 Bad Request
- [x] Clarify the purpose of tasks | Task tools — These are custom Worker MCP tools backed by D1 (not OC's built-in task system). They were built as part of the moltworker Worker MCP server — src/tools/create-task.ts, etc. They store tasks in the D1 database
- [x] Verify obsidian notes script is being loaded
- [x] Granola auth keeps failing
- [x] Enable compaction and context pruning in OC | `claude --resume "context-engineering-openclaw"`
- [x] Perform a memory purge and workspace reset
- [x] Update TASKS.md with the most recent priorities

# Active

## v.3 — Context Engineering & Platform Capabilities (Epic: MOL-1)
- [x] Should openclaw have commit + push access for its container workspace?
- [x] Steal tips from claude code (programmatic tool calling → batch_web_action, tool search → deferred to v.6, context editing → enhanced pruning). Spec: `docs/superpowers/specs/2026-03-27-context-engineering-v3-design.md`
- [x] Context management techniques — TOOLS-FULL.md / AGENTS-FULL.md replaced by per-category workspace/tools/*.md and workspace/agents/*.md files
- [x] R9 Worker-Side Tool Result Summarization Wave 13 Phase 1. Gemini Flash Lite summarizes results >16K chars, KV cache, opt-in per tool.
- [x] R11 Context Pressure Signaling — Wave 13 Phase 1. Token tracking from LLM proxy, KV storage, system message injection at 70%/85%.
- [x] Create this BACKLOG.md file and convert each task into a ticket on the MOL JIRA board
- [ ] `MOL-8` Turn the Task Management List into an interactive proprietary Kanban board using /playground
- [ ] `MOL-9` Check logs: Mar 27, 2:08:39 PM gemini-2.0-flash failure
- [ ] `MOL-11` Improve task, planning and browser use with skills and browserbase | Incorporate openclaw studio browserbase and multi agent dev into OC - upgrade to the latest version: https://youtu.be/yl_X0Frb8mU?si=6yffCOloudjySUcy
- [ ] `MOL-13` Rate limiting for batch_web_action sub-actions — currently 1 batch counts as 1 request against rate limiter but executes up to 20 sub-operations. Consider per-sub-action counting or separate batch rate budget.
- [ ] `MOL-16` Persistent OC Process (Gateway Mode): DO sticky addressing, session multiplexing.
- [ ] `MOL-21` Install Zenity AI and other ideas from Alpha Sig blog: https://github.com/zenitysec/openclaw-security-platform | https://mail.google.com/mail/u/0/?tab=rm&ogbl#inbox/FMfcgzQgLFfdPKZHJqNzfKNJrCrrBkDr
- [ ] `MOL-26` Prevent OC from unapproved self-extensions and downloading skills on its own
- [ ] `MOL-31` Adapt all anthropic skills currently being used in CC for OC
- [ ] `MOL-37` Download top openclaw skills from clawdhub
- [ ] `MOL-43` Research and apply intelligent reasoning optimization across all model providers
- [ ] `MOL-49` Claude Code delegation handler + integration and heartbeats for coding tasks  | Enhanced Claude Code delegation (future — high effort). For actual code/dev work, evolve delegate_code_task or wire up. Claude Code as a tool. This is already partially built and gated behind HITL. Defer this to a later design.
- [ ] `MOL-53` Enable auto mode for Claude code and draw inspiration from this article for our moltworkers project | Claude Code auto mode: a safer way to skip permissions \ Anthropic https://share.google/b4Pi5Mff9lBjc9SBW

## v.4 — Security Hardening & Deploy (Epic: MOL-2)
- [ ] `MOL-10` Skill-Scoped Context Profiles: Extend SkillMetadata with contextProfile.
- [ ] `MOL-12` Cherry pick OpenShell and OpenFang's security patterns (default-deny networking, binary-scoped policies, L7 egress inspection): `/Users/wills_mac_mini/Will's Vault/Moltworkers CF/OpenShell Patterns worth stealing.md` | steal best security patterns from rampart, OC'S security settings, ironclaw, clawsec, VirusTotal, carapace, Cisco OSS scanner, nanoclaw, etc.
- [ ] `MOL-15` Consider project-based workspace structure
- [ ] `MOL-17` Research gateway providers w/ E2E encryption (whatsapp + slack)
- [ ] `MOL-20` Audit current set of security settings & and make sure that they're working as expected
- [ ] `MOL-25` Audit API security per Byte Byte Go: https://mail.google.com/mail/u/0/?tab=rm&ogbl#inbox/FMfcgzQgKvMgkmJlBVCNWkKVdgJtjhXr
- [ ] `MOL-29` Audit CF set-up to get recommendations for security (zero trust, Security insights, AI gateway settings, WAF, load balancing, guardrails, DLP, secret store, etc.) - make sure auth works and we have zero trust enabled
- [ ] `MOL-36` Create an adversarial pen test agent with CF workers and kimi k2.5 - have it scan for vulnerabilities and delegate, open up issues in GH and delegate coding tasks to Claude Code to fix vulnerabilities and issues
- [ ] `MOL-42` Create guide to make it more intuitive and user friendly
- [ ] `MOL-47` Pen test, JWT, OWASP Top 10, CF config scan and recommendations

## v.5 — Observability, Rebranding & Deploy (Epic: MOL-3)
- [ ] `MOL-83` Container config hot-reload — mount openclaw.json from R2 instead of Docker COPY so config updates don't require image rebuild. Add `openclaw doctor --fix` to entrypoint.sh as runtime self-heal. Eliminates 10-30 min fix cycle for config issues. See: 2026-04-01 captureContent/plugin debugging session.
- [ ] `MOL-14` SSH into claude code via android app (set up remote access)
- [ ] `MOL-18` Write-action HITL via ag-ui — replace TUI confirmation with rich ag-ui frontend
- [x] `MOL-22` OTel tracing: Worker auto-instrumentation + OpenClaw diagnostics + Axiom backend + custom Worker spans (PRs #60, #62). AI Gateway OTel destination: `https://api.axiom.co/v1/traces` with Axiom auth headers.
- [ ] `MOL-27` Promptfoo for evals and red teaming (pen testing, adversarial attacks): https://github.com/promptfoo/promptfoo
- [ ] `MOL-32` Decide if Posthog is still needed for app analytics or whether we should use CF: https://posthog.com/
- [ ] `MOL-39` Rename resources from moltworker -> achilles: Important: Use a custom domain that's already owned to enable cloudflare WAF as described in detail here:`/Users/wills_mac_mini/Will's Vault/Moltworkers CF/WAF & Custom Domains.md` | Changing name in wrangler.toml creates a new worker on deploy. Secrets must be re-set, Telegram webhook re-pointed, and the old worker deleted | In CF dashboard (or via API): create AI Gateway named achilles | The D1 database (`moltworker-db`) and R2 buckets (`moltworker-storage`, etc.) also have 'moltworker' in their names. These can't be renamed without recreating + migrating data
- [ ] `MOL-46` Pen test, JWT, OWASP Top 10, CF config scan and recommendations

## v.6 — Browser Automation, Agents & Deploy (Epic: MOL-4)
- [ ] `MOL-19` Browserbase, Stagehand and Actionbook for Web Browsing
- [ ] `MOL-23` Wire new job hunter agent, using job-hunter for inspiration; but make sure it's able to adapt and reflect (to avoid issues we experienced with CC's job-hunter) expand to messaging and referrals on LinkedIn, and using the Indeed MCP and greenhouse job search
- [ ] `MOL-28` Decide the fate of the Anthropic Max account vs. ChatGPT Codex
- [ ] `MOL-34` Add Google Model Armor
- [ ] `MOL-40` CF worker pen test agent
- [ ] `MOL-45` Add OCR image processing (via Gemini or Deepseek OCR hosted locally)
- [ ] `MOL-50` Make sure OC can recieve attachements via telegram
- [ ] `MOL-55` Look into Claude codes new auto dream and auto memory features for OC
- [ ] `MOL-59` `tool_discover` MCP tool — deferred tool loading (Claude Code's tool search pattern). Return core 8-9 tools from `tools/list`, remaining discoverable on demand. Revisit when tool count grows beyond 30. Ref: `docs/superpowers/specs/2026-03-27-context-engineering-v3-design.md` Phase 2
- [ ] `MOL-62` Pen test, JWT, OWASP Top 10, CF config scan and recommendations

## v.7 — Multi-Agent Orchestration & New Agents (Epic: MOL-5)
- [ ] `MOL-24` A2A for multi-agent / sub-agent orchestration
- [ ] `MOL-30` Evaluate Plano Arch-router for LLM-based model orchestration: `/Users/wills_mac_mini/Will's Vault/Moltworkers CF/Plano Model Orchestration.md`
- [ ] `MOL-35` Wire new social media agent starting with LinkedIn and Substack
- [ ] `MOL-41` Wire new AI newsletter and briefing agent
- [ ] `MOL-48` CopilotKit integration — dedicated chatbot use case + AI learning prototype; ag-ui evaluation for MCP app integration
- [ ] `MOL-52` Browser is headless / consider headed browser for most tasks
- [ ] `MOL-56` Wire new Financial agent for expense management, budgeting and retirement planning using retirement planner for inspiration
- [ ] `MOL-58` UCP integration — unified commerce protocol with x402 & Stripe MCP tools for shopping
- [ ] `MOL-61` Pen test, JWT, OWASP Top 10, CF config scan and recommendations

## v.8 — SDK Support, Classification & Deploy (Epic: MOL-6)
- [ ] `MOL-33` Build support for Claude API, Langchain, Pydantic, and Responses API
- [ ] `MOL-38` Build for CF workers support
- [ ] `MOL-44` Build for OSS (HF), deepseek, qwen and kimi as the top models
- [ ] `MOL-51` Paperclip: Open-source orchestration for zero-human companies | https://github.com/paperclipai/paperclip
- [ ] `MOL-54` Add OpenAI content moderation API
- [ ] `MOL-57` Build rampart-style LLM-based classification via workers: https://github.com/peg/rampart | Pattern matching handles 95%+ of decisions instantly. The optional rampart-verify sidecar adds LLM-based classification for ambiguous commands. All decisions go to a hash-chained audit trail.
- [ ] `MOL-60` Enable DLP in CF (requires upgrade of zero trust account)
- [ ] `MOL-63` Enable a mock server for dev env with miniflare `/Users/wills_mac_mini/Will's Vault/Moltworkers CF/Separate Dev env with Miniflare.md`
- [ ] `MOL-64` Pen test, JWT, OWASP Top 10, CF config scan and recommendations
