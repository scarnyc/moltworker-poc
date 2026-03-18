// Architecture note (Wave 1, 2026-03-17):
// Worker = security boundary (Hono). NOT the agent runtime.
// Agent loop: OpenClaw in Productivity Container, calling GPT 4.5
//   via Worker LLM proxy -> AI Gateway.
// Worker provides: MCP server (HITL-gated API tools), LLM proxy,
//   OAuth refresh, Telegram webhook for confirmations.
// Two containers: Productivity (OpenClaw + GWS CLI) and Code (Claude Code CLI).
// Container SDK integration in Wave 2.

export type Env = {
	// Cloudflare bindings
	DB: D1Database;
	KV: KVNamespace;
	R2: R2Bucket;
	R2_SKILLS: R2Bucket;
	R2_SESSIONS: R2Bucket;
	R2_WORKSPACE: R2Bucket; // Code Container task workspace
	CONTAINERS: unknown; // Cloudflare Containers binding — typed as unknown until SDK available

	// Workers Secrets (set via `wrangler secret put`)
	SANDBOX_AUTH_TOKEN: string;
	OPENAI_API_KEY: string;
	ATLASSIAN_API_TOKEN: string;
	ATLASSIAN_EMAIL: string;
	ATLASSIAN_DOMAIN: string;
	GOOGLE_CLIENT_ID: string;
	GOOGLE_CLIENT_SECRET: string;
	GOOGLE_FULL_SCOPE_REFRESH_TOKEN: string;
	GOOGLE_REFRESH_TOKEN_READONLY: string;
	GRANOLA_API_KEY: string;
	TELEGRAM_BOT_TOKEN: string;
	BRAVE_SEARCH_KEY: string;
	CODE_DEPLOY_KEY: string;

	// Environment variables (wrangler.toml [vars])
	ENVIRONMENT: string;
	TELEGRAM_CHAT_ID: string;
	AI_GATEWAY_URL: string;
	WORKER_URL: string;
};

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

export interface ProductivityContainerConfig {
	readonly sleepAfter: string;
	readonly env: {
		readonly GOOGLE_WORKSPACE_CLI_TOKEN: string;
	};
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
