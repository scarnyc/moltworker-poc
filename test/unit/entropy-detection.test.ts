import { describe, expect, it } from "vitest";
import { detectHighEntropyStrings, shannonEntropy } from "../../src/security/credential-filter";

describe("Shannon Entropy", () => {
	it("returns 0 for uniform string", () => {
		expect(shannonEntropy("aaaa")).toBe(0);
	});

	it("returns positive entropy for varied string", () => {
		expect(shannonEntropy("abcd")).toBeGreaterThan(0);
	});

	it("returns 0 for empty string", () => {
		expect(shannonEntropy("")).toBe(0);
	});

	it("returns higher entropy for more varied strings", () => {
		const lowEntropy = shannonEntropy("aabb");
		const highEntropy = shannonEntropy("abcdefgh");
		expect(highEntropy).toBeGreaterThan(lowEntropy);
	});
});

describe("High Entropy String Detection", () => {
	it("detects high-entropy random string (API key-like)", () => {
		// A random-looking string with high entropy
		const apiKey = "xK9mR2pL5vQ8nJ3wT6yB1cF4hG7aD0eZ";
		const result = detectHighEntropyStrings(`key: ${apiKey}`);
		expect(result.detected).toBe(true);
		expect(result.matches).toContain(apiKey);
	});

	it("does NOT detect UUIDs (allowlisted)", () => {
		const uuid = "550e8400-e29b-41d4-a716-446655440000";
		const result = detectHighEntropyStrings(`id: ${uuid}`);
		expect(result.detected).toBe(false);
	});

	it("does NOT detect hex hashes (allowlisted)", () => {
		const sha256 = "a".repeat(32) + "b".repeat(32); // 64 hex chars
		const result = detectHighEntropyStrings(`hash: ${sha256}`);
		expect(result.detected).toBe(false);
	});

	it("skips strings shorter than minLength", () => {
		const result = detectHighEntropyStrings("short");
		expect(result.detected).toBe(false);
	});

	it("does NOT flag normal English text", () => {
		const result = detectHighEntropyStrings(
			"This is a normal sentence about everyday topics and nothing secret",
		);
		expect(result.detected).toBe(false);
	});

	it("respects custom config thresholds", () => {
		// Very permissive config — nothing should be detected
		const result = detectHighEntropyStrings("xK9mR2pL5vQ8nJ3wT6yB1cF4hG7aD0eZ", {
			minLength: 100,
			minEntropy: 10,
		});
		expect(result.detected).toBe(false);
	});

	it("does NOT detect base64 with padding (allowlisted)", () => {
		const base64 = "SGVsbG8gV29ybGQgdGhpcyBpcyBhIHRlc3Q=";
		const result = detectHighEntropyStrings(`data: ${base64}`);
		expect(result.detected).toBe(false);
	});

	it("returns empty matches array when nothing detected", () => {
		const result = detectHighEntropyStrings("just normal text here");
		expect(result.matches).toEqual([]);
	});
});

describe("filterCredentials with entropy detection (integration)", () => {
	it("catches unknown credential format via entropy", async () => {
		const { filterCredentials } = await import("../../src/security/credential-filter");
		// A fake credential that doesn't match known patterns
		const unknownKey = "xK9mR2pL5vQ8nJ3wT6yB1cF4hG7aD0eZ";
		const result = filterCredentials(`secret: ${unknownKey}`);
		expect(result).toContain("[REDACTED]");
		expect(result).not.toContain(unknownKey);
	});

	it("still passes through normal text", async () => {
		const { filterCredentials } = await import("../../src/security/credential-filter");
		const input = "Hello, this is a normal response with no secrets.";
		expect(filterCredentials(input)).toBe(input);
	});
});
