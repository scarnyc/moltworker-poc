import type { MiddlewareHandler } from "hono";
import { DEFAULT_NETWORK_POLICY } from "../security/network-policy";
import { DEFAULT_TOOL_POLICY } from "../security/tool-policy";
import type { Env, PolicyConfig, ToolPolicyConfig } from "../types";

/** Deep-freeze a ToolPolicyConfig so nested entries and conditionalRules are immutable */
function deepFreezeToolPolicy(policy: ToolPolicyConfig): ToolPolicyConfig {
	const frozen: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(policy)) {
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
				credentialBindings: [],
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
