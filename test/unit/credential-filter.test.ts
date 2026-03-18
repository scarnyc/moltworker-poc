import { describe, expect, it } from "vitest";
import { CredentialFilter } from "../../src/security/credential-filter";

describe("CredentialFilter", () => {
	describe("filter", () => {
		it("should redact Telegram bot tokens", () => {
			const input = "token: 123456789:ABCdefGHIjklMNOpqrsTUVwxyz_0123456789";
			const result = CredentialFilter.filter(input);
			expect(result).not.toContain("ABCdefGHI");
			expect(result).toContain("[REDACTED]");
		});

		it("should redact GitHub PATs", () => {
			const input = "auth: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh";
			const result = CredentialFilter.filter(input);
			expect(result).toBe("auth: [REDACTED]");
		});

		it("should redact OpenAI/Anthropic keys", () => {
			const input = "key: sk-abcdefghijklmnopqrstuvwxyz0123456789";
			const result = CredentialFilter.filter(input);
			expect(result).toBe("key: [REDACTED]");
		});

		it("should redact Google API keys", () => {
			const input = "key: AIzaSyA-fake-key-for-testing-12345678901";
			const result = CredentialFilter.filter(input);
			expect(result).toBe("key: [REDACTED]");
		});

		it("should redact Google OAuth tokens", () => {
			const input = "Bearer ya29.a0AfH6SMA-fake-access-token-value";
			const result = CredentialFilter.filter(input);
			expect(result).toBe("Bearer [REDACTED]");
		});

		it("should redact Atlassian API tokens", () => {
			const input = "token: ATATT3xFfGF0abcdefghijklmnopqrstuvwxyz";
			const result = CredentialFilter.filter(input);
			expect(result).toBe("token: [REDACTED]");
		});

		it("should redact Brave Search API keys", () => {
			const input = "key: BSA-abcdefghijklmnop0123456789";
			const result = CredentialFilter.filter(input);
			expect(result).toContain("[REDACTED]");
			expect(result).not.toContain("BSA-");
		});

		it("should redact our own placeholder tokens", () => {
			const input = "using MOLTWORKER_PLACEHOLDER_TELEGRAM_BOT_TOKEN here";
			const result = CredentialFilter.filter(input);
			expect(result).toBe("using [REDACTED] here");
		});

		it("should redact multiple credentials in one string", () => {
			const input =
				"key: sk-abcdefghijklmnopqrstuvwxyz012345678 and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh";
			const result = CredentialFilter.filter(input);
			expect(result).not.toContain("sk-");
			expect(result).not.toContain("ghp_");
		});

		it("should not modify strings without credentials", () => {
			const input = "Hello, this is a normal response with no secrets.";
			expect(CredentialFilter.filter(input)).toBe(input);
		});

		it("should handle empty string", () => {
			expect(CredentialFilter.filter("")).toBe("");
		});

		it("should redact AWS access keys", () => {
			const input = "key: AKIAIOSFODNN7EXAMPLE";
			const result = CredentialFilter.filter(input);
			expect(result).not.toContain("AKIA");
			expect(result).toContain("[REDACTED]");
		});

		it("should redact GitHub fine-grained PATs", () => {
			const input = "auth: github_pat_" + "a".repeat(82);
			const result = CredentialFilter.filter(input);
			expect(result).not.toContain("github_pat_");
			expect(result).toContain("[REDACTED]");
		});
	});

	describe("containsCredential", () => {
		it("should return true when credentials present", () => {
			expect(
				CredentialFilter.containsCredential("key sk-abcdefghijklmnopqrstuvwxyz012345678"),
			).toBe(true);
		});

		it("should return false when no credentials present", () => {
			expect(CredentialFilter.containsCredential("just normal text")).toBe(false);
		});
	});
});
