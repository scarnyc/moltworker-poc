export const CREDENTIAL_PATTERN_FACTORIES: Array<{
	name: string;
	create: () => RegExp;
}> = [
	{ name: "telegram_bot_token", create: () => /[0-9]{8,10}:[A-Za-z0-9_-]{35}/g },
	{ name: "github_pat", create: () => /ghp_[0-9a-zA-Z]{34,}/g },
	{ name: "github_fine_grained", create: () => /github_pat_[0-9a-zA-Z_]{82}/g },
	{ name: "openai_anthropic_key", create: () => /sk-[a-zA-Z0-9]{32,}/g },
	{ name: "anthropic_api_key", create: () => /sk-ant-[a-zA-Z0-9_-]{90,}/g },
	{ name: "google_api_key", create: () => /AIza[0-9A-Za-z_-]{35,}/g },
	{ name: "google_oauth_token", create: () => /ya29\.[0-9A-Za-z_-]+/g },
	{ name: "atlassian_api_token", create: () => /ATATT[0-9A-Za-z_+/=-]{20,}/g },
	{ name: "aws_access_key", create: () => /AKIA[0-9A-Z]{16}/g },
	{ name: "brave_search_key", create: () => /BSA-[a-zA-Z0-9]{20,}/g },
	{ name: "browserbase_api_key", create: () => /bb_live_[a-zA-Z0-9]{20,}/g },
	{ name: "granola_api_key", create: () => /grnl-[a-zA-Z0-9_-]{10,}/g },
	{ name: "moltworker_placeholder", create: () => /MOLTWORKER_PLACEHOLDER_[A-Z_]+/g },
];
