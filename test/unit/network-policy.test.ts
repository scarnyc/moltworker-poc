import { describe, expect, it } from "vitest";
import {
	DEFAULT_NETWORK_POLICY,
	validateEgressUrl,
	validateNetworkPolicy,
} from "../../src/security/network-policy";

describe("Network Policy", () => {
	it("should allow atlassian.net domains", () => {
		expect(() =>
			validateNetworkPolicy(
				new URL("https://mycompany.atlassian.net/rest/api/3/search"),
				DEFAULT_NETWORK_POLICY,
			),
		).not.toThrow();
	});

	it("should allow googleapis.com domains", () => {
		expect(() =>
			validateNetworkPolicy(
				new URL("https://www.googleapis.com/calendar/v3/events"),
				DEFAULT_NETWORK_POLICY,
			),
		).not.toThrow();
	});

	it("should allow api.granola.ai", () => {
		expect(() =>
			validateNetworkPolicy(new URL("https://api.granola.ai/v0/notes"), DEFAULT_NETWORK_POLICY),
		).not.toThrow();
	});

	it("should allow api.search.brave.com", () => {
		expect(() =>
			validateNetworkPolicy(
				new URL("https://api.search.brave.com/res/v1/web/search"),
				DEFAULT_NETWORK_POLICY,
			),
		).not.toThrow();
	});

	it("should allow api.telegram.org", () => {
		expect(() =>
			validateNetworkPolicy(
				new URL("https://api.telegram.org/bot123/sendMessage"),
				DEFAULT_NETWORK_POLICY,
			),
		).not.toThrow();
	});

	it("should allow gateway.ai.cloudflare.com", () => {
		expect(() =>
			validateNetworkPolicy(
				new URL("https://gateway.ai.cloudflare.com/v1/account/gateway/openai/chat/completions"),
				DEFAULT_NETWORK_POLICY,
			),
		).not.toThrow();
	});

	it("should block unlisted domains", () => {
		expect(() =>
			validateNetworkPolicy(new URL("https://evil.com/steal-data"), DEFAULT_NETWORK_POLICY),
		).toThrow("not in allowed domains");
	});

	it("should block unlisted subdomains of non-wildcarded domains", () => {
		expect(() =>
			validateNetworkPolicy(new URL("https://evil.telegram.org/something"), DEFAULT_NETWORK_POLICY),
		).toThrow("not in allowed domains");
	});

	it("should still apply SSRF guard on allowed domains", () => {
		expect(() =>
			validateNetworkPolicy(new URL("https://127.0.0.1/api"), DEFAULT_NETWORK_POLICY),
		).toThrow();
	});

	it("should support custom policy with different allowed domains", () => {
		const customPolicy = {
			allowedDomains: ["custom.example.com"],
			deniedDomains: [],
			deniedPatterns: [],
		};
		expect(() =>
			validateNetworkPolicy(new URL("https://custom.example.com/api"), customPolicy),
		).not.toThrow();
		expect(() =>
			validateNetworkPolicy(new URL("https://api.telegram.org/bot/send"), customPolicy),
		).toThrow("not in allowed domains");
	});

	it("should block explicitly denied domains", () => {
		const policy = {
			allowedDomains: ["example.com"],
			deniedDomains: ["evil.example.com"],
			deniedPatterns: [],
		};
		expect(() => validateNetworkPolicy(new URL("https://evil.example.com/api"), policy)).toThrow(
			"explicitly denied",
		);
	});

	it("should block domains matching denied patterns", () => {
		const policy = {
			allowedDomains: ["example.com"],
			deniedDomains: [],
			deniedPatterns: [/^malware\./],
		};
		expect(() => validateNetworkPolicy(new URL("https://malware.example.com/api"), policy)).toThrow(
			"denied pattern",
		);
	});

	it("should prioritize denied over allowed", () => {
		const policy = {
			allowedDomains: ["example.com"],
			deniedDomains: ["example.com"],
			deniedPatterns: [],
		};
		expect(() => validateNetworkPolicy(new URL("https://example.com/api"), policy)).toThrow(
			"explicitly denied",
		);
	});

	it("should block known exfiltration domains", () => {
		expect(() =>
			validateNetworkPolicy(new URL("https://ngrok-free.app/tunnel"), DEFAULT_NETWORK_POLICY),
		).toThrow("explicitly denied");
		expect(() =>
			validateNetworkPolicy(new URL("https://webhook.site/abc123"), DEFAULT_NETWORK_POLICY),
		).toThrow("explicitly denied");
		expect(() =>
			validateNetworkPolicy(new URL("https://requestbin.com/r/abc"), DEFAULT_NETWORK_POLICY),
		).toThrow("explicitly denied");
	});

	it("should block subdomains of exfiltration domains", () => {
		expect(() =>
			validateNetworkPolicy(new URL("https://foo.ngrok-free.app/tunnel"), DEFAULT_NETWORK_POLICY),
		).toThrow("explicitly denied");
		expect(() =>
			validateNetworkPolicy(
				new URL("https://abc123.pipedream.net/webhook"),
				DEFAULT_NETWORK_POLICY,
			),
		).toThrow("explicitly denied");
	});

	it("should still allow legitimate domains when exfiltration domains are denied", () => {
		expect(() =>
			validateNetworkPolicy(
				new URL("https://mycompany.atlassian.net/rest/api/3/search"),
				DEFAULT_NETWORK_POLICY,
			),
		).not.toThrow();
		expect(() =>
			validateNetworkPolicy(
				new URL("https://www.googleapis.com/calendar/v3/events"),
				DEFAULT_NETWORK_POLICY,
			),
		).not.toThrow();
	});

	it("should have all 8 exfiltration domains in DEFAULT_NETWORK_POLICY", () => {
		const expected = [
			"ngrok-free.app",
			"ngrok.io",
			"requestbin.com",
			"webhook.site",
			"pipedream.net",
			"burpcollaborator.net",
			"interact.sh",
			"oastify.com",
		];
		for (const domain of expected) {
			expect(DEFAULT_NETWORK_POLICY.deniedDomains).toContain(domain);
		}
		expect(DEFAULT_NETWORK_POLICY.deniedDomains).toHaveLength(8);
	});

	describe("validateEgressUrl wrapper", () => {
		it("accepts valid Telegram URL", () => {
			expect(() => validateEgressUrl("https://api.telegram.org/sendMessage")).not.toThrow();
		});

		it("throws with context for non-parseable URL", () => {
			expect(() => validateEgressUrl("not-a-url")).toThrow("Invalid URL");
		});

		it("throws EgressError for non-parseable URL", () => {
			try {
				validateEgressUrl("not-a-url");
				expect.fail("should have thrown");
			} catch (err) {
				expect((err as Error).name).toBe("EgressError");
			}
		});
	});
});
