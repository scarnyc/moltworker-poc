import { describe, expect, it, vi } from "vitest";
import {
	authenticateUser,
	isAuthenticated,
	isAuthorizedUser,
	isValidPassphrase,
	parseAllowedChatIds,
} from "../../src/security/telegram-access";

describe("parseAllowedChatIds", () => {
	it("parses a single ID", () => {
		const ids = parseAllowedChatIds("8614787647");
		expect(ids.size).toBe(1);
		expect(ids.has(8614787647)).toBe(true);
	});

	it("parses multiple comma-separated IDs", () => {
		const ids = parseAllowedChatIds("111,222,333");
		expect(ids.size).toBe(3);
		expect(ids.has(111)).toBe(true);
		expect(ids.has(222)).toBe(true);
		expect(ids.has(333)).toBe(true);
	});

	it("tolerates whitespace around IDs", () => {
		const ids = parseAllowedChatIds(" 111 , 222 , 333 ");
		expect(ids.size).toBe(3);
		expect(ids.has(111)).toBe(true);
	});

	it("returns empty set for empty string", () => {
		const ids = parseAllowedChatIds("");
		expect(ids.size).toBe(0);
	});

	it("filters out non-numeric entries", () => {
		const ids = parseAllowedChatIds("111,abc,222");
		expect(ids.size).toBe(2);
		expect(ids.has(111)).toBe(true);
		expect(ids.has(222)).toBe(true);
	});

	it("filters out negative numbers", () => {
		const ids = parseAllowedChatIds("111,-222,333");
		expect(ids.size).toBe(2);
		expect(ids.has(-222)).toBe(false);
	});

	it("filters out zero", () => {
		const ids = parseAllowedChatIds("0,111");
		expect(ids.size).toBe(1);
		expect(ids.has(0)).toBe(false);
	});

	it("deduplicates repeated IDs", () => {
		const ids = parseAllowedChatIds("111,111,111");
		expect(ids.size).toBe(1);
	});

	it("handles trailing comma", () => {
		const ids = parseAllowedChatIds("111,222,");
		expect(ids.size).toBe(2);
	});
});

describe("isAuthorizedUser", () => {
	it("returns true for ID in the set", () => {
		const ids = new Set([111, 222]);
		expect(isAuthorizedUser(111, ids)).toBe(true);
	});

	it("returns false for ID not in the set", () => {
		const ids = new Set([111, 222]);
		expect(isAuthorizedUser(999, ids)).toBe(false);
	});

	it("returns false for empty set", () => {
		expect(isAuthorizedUser(111, new Set())).toBe(false);
	});
});

describe("isAuthenticated", () => {
	it("returns true when KV has the auth key", async () => {
		const mockKv = { get: vi.fn().mockResolvedValue("1") } as unknown as KVNamespace;
		expect(await isAuthenticated(12345, mockKv)).toBe(true);
		expect(mockKv.get).toHaveBeenCalledWith("tg-auth:12345");
	});

	it("returns false when KV returns null", async () => {
		const mockKv = { get: vi.fn().mockResolvedValue(null) } as unknown as KVNamespace;
		expect(await isAuthenticated(12345, mockKv)).toBe(false);
	});
});

describe("authenticateUser", () => {
	it("writes to KV with correct key and default TTL", async () => {
		const mockKv = { put: vi.fn().mockResolvedValue(undefined) } as unknown as KVNamespace;
		await authenticateUser(12345, mockKv);
		expect(mockKv.put).toHaveBeenCalledWith("tg-auth:12345", "1", { expirationTtl: 86400 });
	});

	it("respects custom TTL", async () => {
		const mockKv = { put: vi.fn().mockResolvedValue(undefined) } as unknown as KVNamespace;
		await authenticateUser(12345, mockKv, 3600);
		expect(mockKv.put).toHaveBeenCalledWith("tg-auth:12345", "1", { expirationTtl: 3600 });
	});
});

describe("isValidPassphrase", () => {
	it("returns true for matching passphrase", () => {
		expect(isValidPassphrase("my-secret-token", "my-secret-token")).toBe(true);
	});

	it("returns true for matching passphrase with whitespace trimming", () => {
		expect(isValidPassphrase("  my-secret-token  ", "my-secret-token")).toBe(true);
	});

	it("returns false for non-matching passphrase", () => {
		expect(isValidPassphrase("wrong-token", "my-secret-token")).toBe(false);
	});

	it("returns false for empty input", () => {
		expect(isValidPassphrase("", "my-secret-token")).toBe(false);
	});
});
