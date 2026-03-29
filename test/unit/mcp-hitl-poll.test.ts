import { describe, expect, it, vi } from "vitest";
import { MAX_POLL_MS, checkRecentApproval, hashArgs } from "../../src/handlers/mcp-server";

describe("HITL poll helpers", () => {
	describe("MAX_POLL_MS", () => {
		it("is set to 60 seconds", () => {
			expect(MAX_POLL_MS).toBe(60_000);
		});
	});

	describe("hashArgs", () => {
		it("produces a 64-char hex string (SHA-256)", async () => {
			const hash = await hashArgs({ a: 1, b: "test" });
			expect(hash).toMatch(/^[a-f0-9]{64}$/);
		});

		it("produces the same hash for same args regardless of insertion order", async () => {
			const hash1 = await hashArgs({ a: 1, b: 2, c: 3 });
			const hash2 = await hashArgs({ c: 3, a: 1, b: 2 });
			expect(hash1).toBe(hash2);
		});

		it("produces different hashes for different args", async () => {
			const hash1 = await hashArgs({ a: 1 });
			const hash2 = await hashArgs({ a: 2 });
			expect(hash1).not.toBe(hash2);
		});

		it("handles empty args", async () => {
			const hash = await hashArgs({});
			expect(hash).toMatch(/^[a-f0-9]{64}$/);
		});

		it("handles nested objects", async () => {
			const hash = await hashArgs({ nested: { deep: true } });
			expect(hash).toMatch(/^[a-f0-9]{64}$/);
		});

		it("produces the same hash for nested objects with different key order", async () => {
			const hash1 = await hashArgs({ outer: { b: 2, a: 1 }, z: { y: { x: 3 } } });
			const hash2 = await hashArgs({ z: { y: { x: 3 } }, outer: { a: 1, b: 2 } });
			expect(hash1).toBe(hash2);
		});

		it("produces the same hash for deeply nested objects regardless of key order", async () => {
			const hash1 = await hashArgs({
				config: { nested: { z: 1, a: 2 }, top: "val" },
				name: "test",
			});
			const hash2 = await hashArgs({
				name: "test",
				config: { top: "val", nested: { a: 2, z: 1 } },
			});
			expect(hash1).toBe(hash2);
		});

		it("handles arrays (order-sensitive)", async () => {
			const hash1 = await hashArgs({ items: [1, 2, 3] });
			const hash2 = await hashArgs({ items: [3, 2, 1] });
			expect(hash1).not.toBe(hash2);
		});
	});

	describe("checkRecentApproval", () => {
		it("returns true when a recent approval with matching args exists", async () => {
			const args = { to: "boss@co.com", subject: "Report" };
			const argsHash = await hashArgs(args);

			const mockDb = {
				prepare: vi.fn().mockReturnValue({
					bind: vi.fn().mockReturnValue({
						all: vi.fn().mockResolvedValue({
							results: [{ tool_args: JSON.stringify(args) }],
						}),
					}),
				}),
			};

			const result = await checkRecentApproval(
				{ DB: mockDb } as unknown as Record<string, unknown>,
				"session-1",
				"send_email",
				argsHash,
			);
			expect(result).toBe(true);

			expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining("pending_confirmations"));
			expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining("status = 'approved'"));
		});

		it("returns false when no recent approval exists", async () => {
			const mockDb = {
				prepare: vi.fn().mockReturnValue({
					bind: vi.fn().mockReturnValue({
						all: vi.fn().mockResolvedValue({ results: [] }),
					}),
				}),
			};

			const result = await checkRecentApproval(
				{ DB: mockDb } as unknown as Record<string, unknown>,
				"session-1",
				"send_email",
				"some-hash",
			);
			expect(result).toBe(false);
		});

		it("returns false when approval exists but args differ", async () => {
			const storedArgs = { to: "other@co.com", subject: "Different" };
			const currentArgs = { to: "boss@co.com", subject: "Report" };
			const currentArgsHash = await hashArgs(currentArgs);

			const mockDb = {
				prepare: vi.fn().mockReturnValue({
					bind: vi.fn().mockReturnValue({
						all: vi.fn().mockResolvedValue({
							results: [{ tool_args: JSON.stringify(storedArgs) }],
						}),
					}),
				}),
			};

			const result = await checkRecentApproval(
				{ DB: mockDb } as unknown as Record<string, unknown>,
				"session-1",
				"send_email",
				currentArgsHash,
			);
			expect(result).toBe(false);
		});

		it("passes sessionId and toolName to the query", async () => {
			const bindMock = vi.fn().mockReturnValue({
				all: vi.fn().mockResolvedValue({ results: [] }),
			});
			const mockDb = {
				prepare: vi.fn().mockReturnValue({
					bind: bindMock,
				}),
			};

			await checkRecentApproval(
				{ DB: mockDb } as unknown as Record<string, unknown>,
				"session-xyz",
				"create_jira_issue",
				"some-hash",
			);

			expect(bindMock).toHaveBeenCalledWith("session-xyz", "create_jira_issue", expect.any(String));
		});

		it("uses a 5-minute lookback window", async () => {
			const bindMock = vi.fn().mockReturnValue({
				all: vi.fn().mockResolvedValue({ results: [] }),
			});
			const mockDb = {
				prepare: vi.fn().mockReturnValue({
					bind: bindMock,
				}),
			};

			const before = Date.now();
			await checkRecentApproval(
				{ DB: mockDb } as unknown as Record<string, unknown>,
				"session-1",
				"send_email",
				"some-hash",
			);
			const after = Date.now();

			// Third arg should be an ISO timestamp roughly 5 minutes ago
			const fiveMinAgoStr = bindMock.mock.calls[0][2] as string;
			const fiveMinAgoMs = new Date(fiveMinAgoStr).getTime();
			const expectedMs = before - 5 * 60 * 1000;
			expect(fiveMinAgoMs).toBeGreaterThanOrEqual(expectedMs - 1000);
			expect(fiveMinAgoMs).toBeLessThanOrEqual(after - 5 * 60 * 1000 + 1000);
		});

		it("skips rows with malformed tool_args JSON gracefully", async () => {
			const args = { to: "boss@co.com" };
			const argsHash = await hashArgs(args);

			const mockDb = {
				prepare: vi.fn().mockReturnValue({
					bind: vi.fn().mockReturnValue({
						all: vi.fn().mockResolvedValue({
							results: [{ tool_args: "not-valid-json{{{" }, { tool_args: JSON.stringify(args) }],
						}),
					}),
				}),
			};

			const result = await checkRecentApproval(
				{ DB: mockDb } as unknown as Record<string, unknown>,
				"session-1",
				"send_email",
				argsHash,
			);
			expect(result).toBe(true);
		});

		it("throws on D1 failure (caller handles graceful degradation)", async () => {
			const mockDb = {
				prepare: vi.fn().mockReturnValue({
					bind: vi.fn().mockReturnValue({
						all: vi.fn().mockRejectedValue(new Error("D1 unavailable")),
					}),
				}),
			};

			await expect(
				checkRecentApproval(
					{ DB: mockDb } as unknown as Record<string, unknown>,
					"session-1",
					"send_email",
					"some-hash",
				),
			).rejects.toThrow("D1 unavailable");
		});
	});
});
