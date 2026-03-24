import type { MiddlewareHandler } from "hono";
import { DEFAULT_NETWORK_POLICY } from "../security/network-policy";
import { checkRegexSafety } from "../security/regex-safety";
import { DEFAULT_TOOL_POLICY } from "../security/tool-policy";
import type { Env, PolicyConfig, ToolPolicyConfig } from "../types";

/** Deep-freeze a ToolPolicyConfig so nested entries and conditionalRules are immutable */
function deepFreezeToolPolicy(policy: ToolPolicyConfig): ToolPolicyConfig {
	const frozen: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(policy)) {
		if (entry.conditionalRules) {
			for (const rule of entry.conditionalRules) {
				try {
					new RegExp(rule.pattern, "i");
				} catch (err) {
					throw new Error(
						`Invalid regex in tool policy conditional rule for "${key}": ${rule.pattern} — ${err instanceof Error ? err.message : "invalid pattern"}`,
					);
				}
				const issue = checkRegexSafety(rule.pattern);
				if (issue) {
					throw new Error(`Unsafe conditional rule pattern for tool "${key}": ${issue}`);
				}
			}
		}
		frozen[key] = Object.freeze({
			...entry,
			conditionalRules: entry.conditionalRules
				? Object.freeze(entry.conditionalRules.map((r) => Object.freeze(r)))
				: undefined,
		});
	}
	return Object.freeze(frozen) as ToolPolicyConfig;
}

export function createPolicyFreezeMiddleware() {
	let frozen = false;
	let policyConfig: Readonly<PolicyConfig> | null = null;

	function freeze(config: PolicyConfig): void {
		if (frozen) {
			console.warn("POLICY: Attempted to re-freeze policy after initial freeze — ignoring");
			return;
		}
		policyConfig = Object.freeze({
			networkPolicy: Object.freeze(config.networkPolicy),
			confirmationPolicy: Object.freeze(config.confirmationPolicy),
			credentialBindings: Object.freeze(config.credentialBindings),
			blockedCategories: Object.freeze(config.blockedCategories),
			toolPolicy: deepFreezeToolPolicy(config.toolPolicy),
			injectionSensitivity: config.injectionSensitivity, // string primitive — immutable by nature
		});
		frozen = true;
	}

	function getPolicy(): Readonly<PolicyConfig> | null {
		return policyConfig;
	}

	const middleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
		if (!frozen) {
			freeze({
				networkPolicy: DEFAULT_NETWORK_POLICY,
				confirmationPolicy: { alwaysConfirm: [], neverConfirm: [] },
				credentialBindings: [
					{
						service: "jira",
						boundDomains: ["atlassian.net"],
						placeholder: "MOLTWORKER_PLACEHOLDER_ATLASSIAN_TOKEN",
						authType: "basic" as const,
					},
					{
						service: "granola",
						boundDomains: ["api.granola.ai", "public-api.granola.ai"],
						placeholder: "MOLTWORKER_PLACEHOLDER_GRANOLA_KEY",
						authType: "bearer" as const,
					},
					{
						service: "brave",
						boundDomains: ["api.search.brave.com"],
						placeholder: "MOLTWORKER_PLACEHOLDER_BRAVE_KEY",
						authType: "bearer" as const,
					},
					{
						service: "telegram",
						boundDomains: ["api.telegram.org"],
						placeholder: "MOLTWORKER_PLACEHOLDER_TELEGRAM_TOKEN",
						authType: "bearer" as const,
					},
					{
						service: "google",
						boundDomains: ["googleapis.com"],
						placeholder: "MOLTWORKER_PLACEHOLDER_GOOGLE_TOKEN",
						authType: "bearer" as const,
					},
					{
						service: "openai",
						boundDomains: ["gateway.ai.cloudflare.com"],
						placeholder: "MOLTWORKER_PLACEHOLDER_OPENAI_KEY",
						authType: "bearer" as const,
					},
					{
						service: "anthropic",
						boundDomains: ["gateway.ai.cloudflare.com"],
						placeholder: "MOLTWORKER_PLACEHOLDER_ANTHROPIC_KEY",
						authType: "bearer" as const,
					},
					{
						service: "google-ai",
						boundDomains: ["gateway.ai.cloudflare.com", "generativelanguage.googleapis.com"],
						placeholder: "MOLTWORKER_PLACEHOLDER_GOOGLE_AI_KEY",
						authType: "query_param" as const,
					},
				],
				blockedCategories: [],
				toolPolicy: DEFAULT_TOOL_POLICY,
				injectionSensitivity: "balanced" as const,
			});
		}
		c.set("policy" as never, policyConfig);
		await next();
	};

	return { middleware, freeze, getPolicy };
}
