import { describe, expect, it, vi } from "vitest";
import {
	authenticateUser,
	generateAuthLink,
	isAuthenticated,
	isAuthorizedUser,
	isValidPassphrase,
	lookupChannelIdentity,
	parseAllowedChatIds,
} from "../../src/security/telegram-access";

describe("parseAllowedChatIds", () => {
	it("parses a single ID", () => {
		const ids = parseAllowedChatIds("1234567890");
		expect(ids.size).toBe(1);
		expect(ids.has(1234567890)).toBe(true);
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

describe("lookupChannelIdentity", () => {
	it("returns email for linked and non-expired identity", async () => {
		const futureDate = new Date(Date.now() + 86400000).toISOString();
		const mockDb = {
			prepare: vi.fn().mockReturnValue({
				bind: vi.fn().mockReturnValue({
					first: vi.fn().mockResolvedValue({
						cf_access_email: "test@example.com",
						expires_at: futureDate,
					}),
				}),
			}),
		} as unknown as D1Database;

		const email = await lookupChannelIdentity(mockDb, "telegram", "12345");
		expect(email).toBe("test@example.com");
	});

	it("returns null when no identity linked", async () => {
		const mockDb = {
			prepare: vi.fn().mockReturnValue({
				bind: vi.fn().mockReturnValue({
					first: vi.fn().mockResolvedValue(null),
				}),
			}),
		} as unknown as D1Database;

		const email = await lookupChannelIdentity(mockDb, "telegram", "99999");
		expect(email).toBeNull();
	});

	it("returns null when expires_at is malformed", async () => {
		const mockDb = {
			prepare: vi.fn().mockReturnValue({
				bind: vi.fn().mockReturnValue({
					first: vi.fn().mockResolvedValue({
						cf_access_email: "corrupted@example.com",
						expires_at: "not-a-date",
					}),
				}),
			}),
		} as unknown as D1Database;

		const email = await lookupChannelIdentity(mockDb, "telegram", "12345");
		expect(email).toBeNull();
	});

	it("returns null when identity is expired", async () => {
		const pastDate = new Date(Date.now() - 86400000).toISOString();
		const mockDb = {
			prepare: vi.fn().mockReturnValue({
				bind: vi.fn().mockReturnValue({
					first: vi.fn().mockResolvedValue({
						cf_access_email: "expired@example.com",
						expires_at: pastDate,
					}),
				}),
			}),
		} as unknown as D1Database;

		const email = await lookupChannelIdentity(mockDb, "telegram", "12345");
		expect(email).toBeNull();
	});
});

describe("generateAuthLink", () => {
	it("stores nonce in KV with 10-minute TTL", async () => {
		const mockKv = {
			put: vi.fn().mockResolvedValue(undefined),
		} as unknown as KVNamespace;

		const url = await generateAuthLink(mockKv, "https://moltworker.test", "telegram", "12345");

		expect(mockKv.put).toHaveBeenCalledWith(
			expect.stringContaining("channel-link-nonce:"),
			"telegram:12345",
			{ expirationTtl: 600 },
		);
		expect(url).toContain("https://moltworker.test/auth/channel-link");
		expect(url).toContain("channel=telegram");
		expect(url).toContain("uid=12345");
		expect(url).toContain("nonce=");
	});

	it("generates URL-safe nonce (no +, /, or = characters)", async () => {
		const mockKv = {
			put: vi.fn().mockResolvedValue(undefined),
		} as unknown as KVNamespace;

		const url = await generateAuthLink(mockKv, "https://moltworker.test", "telegram", "12345");
		const nonceMatch = url.match(/nonce=([^&]+)/);
		expect(nonceMatch).not.toBeNull();
		const nonce = nonceMatch![1];
		expect(nonce).not.toContain("+");
		expect(nonce).not.toContain("/");
		expect(nonce).not.toContain("=");
	});

	it("strips trailing slash from workerUrl", async () => {
		const mockKv = {
			put: vi.fn().mockResolvedValue(undefined),
		} as unknown as KVNamespace;

		const url = await generateAuthLink(mockKv, "https://moltworker.test/", "telegram", "12345");
		expect(url).toContain("https://moltworker.test/auth/channel-link");
		expect(url).not.toContain("//auth");
	});
});
