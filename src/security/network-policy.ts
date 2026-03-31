import { EgressError } from "../errors";
import type { NetworkPolicyConfig } from "../types";
import { validateEgressDestination } from "./ssrf-guard";

export const DEFAULT_NETWORK_POLICY: NetworkPolicyConfig = {
	allowedDomains: [
		"atlassian.net",
		"googleapis.com",
		"api.granola.ai",
		"mcp.granola.ai",
		"mcp-auth.granola.ai",
		"public-api.granola.ai",
		"api.search.brave.com",
		"api.telegram.org",
		"gateway.ai.cloudflare.com",
		"api.browserbase.com",
		"api.github.com",
		"mcp.context7.com",
	],
	deniedDomains: [
		"ngrok-free.app",
		"ngrok.io",
		"requestbin.com",
		"webhook.site",
		"pipedream.net",
		"burpcollaborator.net",
		"interact.sh",
		"oastify.com",
	],
	deniedPatterns: [],
};

function isDomainAllowed(hostname: string, allowedDomains: readonly string[]): boolean {
	return allowedDomains.some((domain) => {
		return hostname === domain || hostname.endsWith(`.${domain}`);
	});
}

export function validateNetworkPolicy(url: URL, policy: NetworkPolicyConfig): void {
	// SSRF guard first — blocks private IPs, metadata, non-HTTPS
	validateEgressDestination(url);

	const hostname = url.hostname.toLowerCase();

	// Check denied domains
	if (policy.deniedDomains.some((d) => hostname === d || hostname.endsWith(`.${d}`))) {
		throw new EgressError(`Domain explicitly denied: ${hostname}`);
	}

	// Check denied patterns
	if (
		policy.deniedPatterns.some((p) => {
			p.lastIndex = 0;
			return p.test(hostname);
		})
	) {
		throw new EgressError(`Domain matches denied pattern: ${hostname}`);
	}

	// Check allowed domains
	if (!isDomainAllowed(hostname, policy.allowedDomains)) {
		throw new EgressError(`Domain ${hostname} not in allowed domains`);
	}
}

/**
 * Validate a URL for browser tools: SSRF guard + exfiltration domain blocklist.
 * Does NOT enforce the domain allowlist (browser tools navigate to arbitrary URLs).
 */
export function validateBrowserUrl(url: string | URL): void {
	let parsed: URL;
	try {
		parsed = url instanceof URL ? url : new URL(url);
	} catch {
		throw new EgressError(
			`Invalid URL for browser validation: "${typeof url === "string" ? url.slice(0, 100) : url}"`,
		);
	}

	// SSRF guard — blocks private IPs, metadata, non-HTTPS
	validateEgressDestination(parsed);

	const hostname = parsed.hostname.toLowerCase();

	// Check denied domains (exfiltration blocklist)
	const policy = DEFAULT_NETWORK_POLICY;
	if (policy.deniedDomains.some((d) => hostname === d || hostname.endsWith(`.${d}`))) {
		throw new EgressError(`Domain explicitly denied: ${hostname}`);
	}

	// Check denied patterns
	if (
		policy.deniedPatterns.some((p) => {
			p.lastIndex = 0;
			return p.test(hostname);
		})
	) {
		throw new EgressError(`Domain matches denied pattern: ${hostname}`);
	}
}

/**
 * Validate a URL against the default network policy (SSRF + domain allow/deny).
 * Convenience wrapper — replaces direct validateEgressDestination() calls in tools.
 */
export function validateEgressUrl(url: string | URL): void {
	let parsed: URL;
	try {
		parsed = url instanceof URL ? url : new URL(url);
	} catch {
		throw new EgressError(
			`Invalid URL for egress validation: "${typeof url === "string" ? url.slice(0, 100) : url}"`,
		);
	}
	validateNetworkPolicy(parsed, DEFAULT_NETWORK_POLICY);
}
