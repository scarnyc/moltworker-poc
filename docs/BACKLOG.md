# Backlog

## MVP
- [x] Move TASKS.md into the correct bucket / mount in CF — uploaded to moltworker-workspace R2 bucket via setup script
- [ ] Pen test, JWT, OWASP Top 10
- [ ] PII hardening + remaining invariants
- [ ] Cherry pick security patterns from security article: https://claude.ai/code/session_01CTmsU2g4bTWxH7R6PSuBqP
- [ ] cron job on your Mac Mini that uploads changed notes to R2. The Mac Mini is always on, and Obsidian vault is a local dir. `~/Will's Vault/` → wrangler r2 object put → R2 → FUSE mount → container | No Cloudflare app needed. Just a script that runs on a schedule (e.g., every hour or before the daily briefing at 11:30 UTC)
- [ ] change moltworker.moltworkers url ~ give your productivity bot a name 
- [ ] v0 State Machine diagram & quick start guide


## v.1
- [ ] Plano model routing with prompt caching — GPT latest + fallbacks to Claude Opus, Gemini Flash Lite 3.1; reference [Claude chat 1](https://claude.ai/share/d7e9dbba-dec4-4f28-a3b7-b9920b76bd10), [Claude chat 2](https://claude.ai/share/c67fb5e7-eb4b-4356-be0e-d7ce66dd359c), [OpenAI model docs](https://developers.openai.com/api/docs/guides/latest-model) 
- [ ] LT Memory via sqlite-vec https://github.com/asg017/sqlite-vec & 3-tier memory system (Peter Yang)
- [ ] Install Playwright CLI, Browserbase and Actionbook for Web Browsing
- [ ] Adapt all anthropic skills currently being used in CC for OC
- [ ] Claude Code integrations and heartbeats for coding tasks via notes
- [ ] Wire new job hunter agent, using job-hunter for inspiration; but make sure it's able to adapt and reflect (to avoid issues we experienced with CC's job-hunter) expand to messaging and referrals on LinkedIn, and using the Indeed MCP and greenhouse job search
- [ ] Cherry pick OpenShell and OpenFang's security patterns (default-deny networking, binary-scoped policies, L7 egress inspection): `/Users/wills_mac_mini/Will's Vault/Moltworkers CF/OpenShell Patterns worth stealing.md`
- [ ] Create guide to make it more intuitive and user friendly


## v.2
- [ ] SSH into claude code via android app (set up remote access)
- [ ] Write-action HITL via ag-ui — replace TUI confirmation with rich ag-ui frontend
- [ ] In place of Promptfoo (next bullet) enable opentelemetry endpoint on CF: https://developers.cloudflare.com/ai-gateway/observability/otel-integration/ 
- [ ] Promptfoo for evals and red teaming (pen testing, adversarial attacks): https://github.com/promptfoo/promptfoo
- [ ] Posthog for app analytics: https://posthog.com/
- [ ] Decide the fate of the Anthropic Max account vs. ChatGPT Codex
- [ ] UCP integration — unified commerce protocol with x402 & Stripe MCP tools for shopping
- [ ] Add Google Model Armor


## v.3
- [ ] A2A for multi-agent orchestration
- [ ] Wire new social media agent starting with LinkedIn and Substack
- [ ] Wire new AI newsletter and briefing agent
- [ ] CopilotKit integration — dedicated chatbot use case + AI learning prototype; ag-ui evaluation for MCP app integration
- [ ] Wire new Financial agent for expense management, budgeting and retirement planning using retirement planner for inspiration


## v.4
- [ ] Build support for Claude API, Langchain, Pydantic, and Responses API
- [ ] Build for CF workers support
- [ ] Build for OSS (HF), deepseek, qwen and kimi as the top models
- [ ] JIRA setup for briefing
- [ ] Paperclip: Open-source orchestration for zero-human companies | https://github.com/paperclipai/paperclip
- [ ] Add OpenAI content moderation API
- [ ] Build rampart-style LLM-based classification via workers: https://github.com/peg/rampart | Pattern matching handles 95%+ of decisions instantly. The optional rampart-verify sidecar adds LLM-based classification for ambiguous commands. All decisions go to a hash-chained audit trail.
- Enable DLP in CF (requires upgrade of zero trust account)
- Explore SSH into mac mini for desktop tasks
