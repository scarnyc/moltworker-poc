import { describe, expect, it } from "vitest";
import { validateCredentialScope } from "../../src/security/credential-scope";
import type { CredentialBinding } from "../../src/types";

const TEST_BINDINGS: CredentialBinding[] = [
	{
		service: "jira",
		boundDomains: ["atlassian.net"],
		placeholder: "MOLTWORKER_PLACEHOLDER_ATLASSIAN_TOKEN",
		authType: "basic",
	},
	{
		service: "google",
		boundDomains: ["googleapis.com"],
		placeholder: "MOLTWORKER_PLACEHOLDER_GOOGLE_TOKEN",
		authType: "bearer",
	},
	{
		service: "brave",
		boundDomains: ["api.search.brave.com"],
		placeholder: "MOLTWORKER_PLACEHOLDER_BRAVE_KEY",
		authType: "query_param",
	},
];

describe("validateCredentialScope", () => {
	it("returns valid when bindings array is empty (no enforcement)", () => {
		const result = validateCredentialScope("jira", "atlassian.net", []);
		expect(result.valid).toBe(true);
		expect(result.reason).toBeUndefined();
	});

	it("returns valid when service is not in bindings (fail-open)", () => {
		const result = validateCredentialScope("slack", "slack.com", TEST_BINDINGS);
		expect(result.valid).toBe(true);
		expect(result.reason).toBeUndefined();
	});

	it("returns valid when service matches and domain matches exactly", () => {
		const result = validateCredentialScope("jira", "atlassian.net", TEST_BINDINGS);
		expect(result.valid).toBe(true);
	});

	it("returns valid for subdomain match (e.g., foo.atlassian.net matches atlassian.net)", () => {
		const result = validateCredentialScope("jira", "mycompany.atlassian.net", TEST_BINDINGS);
		expect(result.valid).toBe(true);
	});

	it("returns invalid when service is in bindings but domain does not match", () => {
		const result = validateCredentialScope("jira", "evil.com", TEST_BINDINGS);
		expect(result.valid).toBe(false);
		expect(result.reason).toContain("jira");
		expect(result.reason).toContain("evil.com");
		expect(result.reason).toContain("atlassian.net");
	});

	it("returns valid when multiple bindings exist and correct one is found", () => {
		const result = validateCredentialScope("brave", "api.search.brave.com", TEST_BINDINGS);
		expect(result.valid).toBe(true);
	});

	it("performs case-insensitive domain matching", () => {
		const result = validateCredentialScope("jira", "MyCompany.Atlassian.NET", TEST_BINDINGS);
		expect(result.valid).toBe(true);
	});

	it("returns invalid when service is in bindings and domain is completely wrong", () => {
		const result = validateCredentialScope("google", "malicious-site.org", TEST_BINDINGS);
		expect(result.valid).toBe(false);
		expect(result.reason).toContain("google");
		expect(result.reason).toContain("malicious-site.org");
		expect(result.reason).toContain("googleapis.com");
	});
});
