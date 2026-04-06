// Architecture: OpenClaw-Driven on Cloudflare
// Worker = security boundary (Hono) — MCP server, LLM proxy, credential injection.
// OpenClaw drives the agent loop inside the container (enableInternet: true).
// Container calls Worker's /api/mcp for tools and /api/sandbox/llm for LLM.
// Container receives no LLM/SaaS API keys — OPENAI_API_KEY is "placeholder".
// Container gets 9 base env vars (SESSION_ID, OPENCLAW_HOME, proxy URLs, sandbox auth,
// placeholder key, Google read-only token, GIT_ACCESS_TIER), +3 R2 FUSE credentials
// when configured, +2 OTel tracing vars when endpoint is set. Max: 14.

import type { BrowserWorker } from "@cloudflare/playwright";

export type Env = {
	// Cloudflare bindings
	DB: D1Database;
	KV: KVNamespace;
	R2: R2Bucket;
	R2_SKILLS: R2Bucket;
	R2_SESSIONS: R2Bucket;
	R2_WORKSPACE: R2Bucket; // Code Container task workspace
	CONTAINERS: DurableObjectNamespace; // Cloudflare Containers binding (OpenClawContainer DO)
	CODE_CONTAINERS: DurableObjectNamespace; // Cloudflare Containers binding (CodeContainer DO)
	SESSIONS_DO: DurableObjectNamespace; // SessionDO binding — one instance per chatId
	BROWSER: BrowserWorker; // Cloudflare Browser Rendering binding

	// Multi-provider AI bindings
	AI: Ai; // Workers AI (embeddings: @cf/baai/bge-small-en-v1.5)
	VECTORIZE: VectorizeIndex; // Memory search index (384-dim, cosine)

	// Workers Secrets (set via `wrangler secret put`)
	SANDBOX_AUTH_TOKEN: string;
	OPENAI_API_KEY: string;
	ANTHROPIC_API_KEY: string;
	GOOGLE_AI_KEY: string;
	BROWSERBASE_API_KEY: string; // v.1.1: Browserbase API fallback for anti-detection browsing
	BROWSERBASE_PROJECT_ID: string; // v.1.1: Browserbase project for persistent sessions
	ATLASSIAN_API_TOKEN: string;
	ATLASSIAN_EMAIL: string;
	ATLASSIAN_DOMAIN: string;
	GOOGLE_CLIENT_ID: string;
	GOOGLE_CLIENT_SECRET: string;
	GOOGLE_FULL_SCOPE_REFRESH_TOKEN: string;
	GOOGLE_REFRESH_TOKEN_READONLY: string;
	GRANOLA_API_KEY: string;
	GRANOLA_OAUTH_TOKEN: string;
	GRANOLA_REFRESH_TOKEN: string;
	GRANOLA_CLIENT_ID: string;
	TELEGRAM_BOT_TOKEN: string;
	TELEGRAM_ACCESS_TOKEN?: string; // Optional passphrase gate for Telegram bot access
	BRAVE_SEARCH_KEY: string;
	CODE_DEPLOY_KEY: string;
	ADMIN_API_KEY: string;
	CF_AIG_TOKEN: string;

	// OTel tracing (optional — container-side diagnostics export)
	OTEL_EXPORTER_OTLP_ENDPOINT?: string;
	OTEL_EXPORTER_OTLP_HEADERS_AUTH?: string;

	// R2 FUSE mount credentials (S3-compatible, scoped to R2 only)
	R2_ACCESS_KEY_ID: string;
	R2_SECRET_ACCESS_KEY: string;

	// Environment variables (wrangler.toml [vars])
	ENVIRONMENT: string;
	TELEGRAM_CHAT_ID: string;
	AI_GATEWAY_URL: string;
	AI_GATEWAY_BASE: string;
	WORKER_URL: string;
	CF_ACCOUNT_ID: string;
	CF_ACCESS_TEAM_DOMAIN: string; // e.g., "myteam.cloudflareaccess.com" — used for JWT JWKS verification
	CF_ACCESS_AUD?: string; // CF Access Application Audience (AUD) tag — validated when present
	BOARD_AUTH_TOKEN: string; // Bearer token for Kanban board UI access
};

/** Shared memory entry categories — used by indexer, mem_observe, housekeeping, and delegation-callback. */
export type MemoryCategory = "briefing" | "chat" | "project" | "principle";

export interface JwtClaims {
	readonly sub: string;
	readonly email: string;
	readonly aud: string | string[];
	readonly iss: string;
	readonly iat: number;
	readonly exp: number;
}

export interface PolicyConfig {
	readonly networkPolicy: Readonly<NetworkPolicyConfig>;
	readonly confirmationPolicy: Readonly<ConfirmationPolicy>;
	readonly credentialBindings: readonly CredentialBinding[];
	readonly blockedCategories: readonly string[];
	readonly toolPolicy: ToolPolicyConfig;
	readonly injectionSensitivity: InjectionSensitivity;
}

export interface NetworkPolicyConfig {
	readonly allowedDomains: readonly string[];
	readonly deniedDomains: readonly string[];
	readonly deniedPatterns: readonly RegExp[];
}

export interface ConfirmationPolicy {
	readonly alwaysConfirm: readonly string[];
	readonly neverConfirm: readonly string[];
}

export interface CredentialBinding {
	readonly service: string;
	readonly boundDomains: readonly string[];
	readonly placeholder: string;
	readonly authType: "bearer" | "basic" | "query_param";
}

export interface CodeContainerConfig {
	readonly sleepAfter: string;
	// No credentials at all.
}

export interface AuditEntry {
	request_id: string;
	action: string;
	actor: string;
	details: string;
}

// --- Tool Policy Engine (Rampart-inspired) ---

export type ToolApprovalMode = "deny" | "ask" | "allow";

export type OwaspCategory =
	| "data-read"
	| "data-write"
	| "data-write-destructive"
	| "web-search"
	| "web-browse"
	| "notification"
	| "code-execution"
	| "uncategorized";

export interface ConditionalRule {
	readonly field: string;
	readonly pattern: string;
	readonly action: ToolApprovalMode;
}

export interface ToolPolicyEntry {
	readonly approvalMode: ToolApprovalMode;
	readonly owaspCategory: OwaspCategory;
	readonly conditionalRules?: readonly ConditionalRule[];
}

export type ToolPolicyConfig = Readonly<Record<string, ToolPolicyEntry>>;
export type InjectionSensitivity = "strict" | "balanced" | "permissive";
