import type { MiddlewareHandler } from "hono";
import { DEFAULT_NETWORK_POLICY } from "../security/network-policy";
import { DEFAULT_TOOL_POLICY } from "../security/tool-policy";
import type { Env, PolicyConfig } from "../types";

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
			toolPolicy: Object.freeze(config.toolPolicy),
			injectionSensitivity: config.injectionSensitivity,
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
