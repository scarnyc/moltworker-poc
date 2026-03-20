import { beforeEach, describe, expect, it, vi } from "vitest";
import { pollConfirmation, requestConfirmation } from "../../src/security/confirmation-gate";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockDb = {
	prepare: vi.fn().mockReturnValue({
		bind: vi.fn().mockReturnValue({
			run: vi.fn().mockResolvedValue({}),
			first: vi.fn().mockResolvedValue(null),
		}),
		first: vi.fn().mockResolvedValue(null),
	}),
	batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }]),
};

const mockEnv = {
	DB: mockDb,
	TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
	TELEGRAM_CHAT_ID: "12345",
};

describe("Confirmation Gate", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("requestConfirmation", () => {
		it("inserts pending_confirmation in D1", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true, result: { message_id: 42 } }),
			});

			await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
				toolName: "send_email",
				args: { to: "boss@co.com", subject: "Report" },
				requestId: "req-001",
				sessionId: "session-001",
			});

			expect(mockDb.prepare).toHaveBeenCalledWith(
				expect.stringContaining("INSERT INTO pending_confirmations"),
			);
		});

		it("sends Telegram message with inline keyboard", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true, result: { message_id: 42 } }),
			});

			await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
				toolName: "send_email",
				args: { to: "boss@co.com", subject: "Report" },
				requestId: "req-001",
				sessionId: "session-001",
			});

			expect(mockFetch).toHaveBeenCalledWith(
				expect.stringContaining("api.telegram.org"),
				expect.objectContaining({
					method: "POST",
					body: expect.stringContaining("reply_markup"),
				}),
			);

			const body = JSON.parse((mockFetch.mock.calls[0]?.[1] as RequestInit).body as string);
			expect(body.reply_markup.inline_keyboard).toBeDefined();
			// Should have Approve and Deny buttons
			const buttons = body.reply_markup.inline_keyboard[0];
			expect(buttons).toHaveLength(2);
			expect(buttons[0].text).toContain("Approve");
			expect(buttons[1].text).toContain("Deny");
		});

		it("returns pending status with confirmation ID", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true, result: { message_id: 42 } }),
			});

			const result = await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
				toolName: "send_email",
				args: { to: "boss@co.com" },
				requestId: "req-001",
				sessionId: "session-001",
			});

			expect(result.status).toBe("pending");
			expect(result.confirmationId).toBeDefined();
			expect(typeof result.confirmationId).toBe("string");
		});

		it("uses the bot token from env in the Telegram URL", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true, result: { message_id: 99 } }),
			});

			await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
				toolName: "delete_file",
				args: { path: "/important.txt" },
				requestId: "req-002",
				sessionId: "session-001",
			});

			expect(mockFetch).toHaveBeenCalledWith(
				`https://api.telegram.org/bot${mockEnv.TELEGRAM_BOT_TOKEN}/sendMessage`,
				expect.any(Object),
			);
		});

		it("includes tool name in the Telegram message text", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true, result: { message_id: 77 } }),
			});

			await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
				toolName: "create_jira_issue",
				args: { project: "OPS" },
				requestId: "req-003",
				sessionId: "session-002",
			});

			const body = JSON.parse((mockFetch.mock.calls[0]?.[1] as RequestInit).body as string);
			expect(body.text).toContain("create_jira_issue");
		});
	});

	describe("pollConfirmation", () => {
		it("returns approved when D1 record is approved", async () => {
			mockDb.prepare.mockReturnValueOnce({
				bind: vi.fn().mockReturnValue({
					first: vi.fn().mockResolvedValue({
						id: "conf-001",
						status: "approved",
						resolved_at: new Date().toISOString(),
					}),
				}),
			});

			const result = await pollConfirmation(
				mockEnv as unknown as Record<string, unknown>,
				"conf-001",
			);
			expect(result.status).toBe("approved");
		});

		it("returns denied when D1 record is denied", async () => {
			mockDb.prepare.mockReturnValueOnce({
				bind: vi.fn().mockReturnValue({
					first: vi.fn().mockResolvedValue({
						id: "conf-001",
						status: "denied",
						resolved_at: new Date().toISOString(),
					}),
				}),
			});

			const result = await pollConfirmation(
				mockEnv as unknown as Record<string, unknown>,
				"conf-001",
			);
			expect(result.status).toBe("denied");
		});

		it("returns pending when no decision yet", async () => {
			mockDb.prepare.mockReturnValueOnce({
				bind: vi.fn().mockReturnValue({
					first: vi.fn().mockResolvedValue({
						id: "conf-001",
						status: "pending",
						resolved_at: null,
					}),
				}),
			});

			const result = await pollConfirmation(
				mockEnv as unknown as Record<string, unknown>,
				"conf-001",
			);
			expect(result.status).toBe("pending");
		});

		it("throws when confirmation ID not found", async () => {
			mockDb.prepare.mockReturnValueOnce({
				bind: vi.fn().mockReturnValue({
					first: vi.fn().mockResolvedValue(null),
				}),
			});

			await expect(
				pollConfirmation(mockEnv as unknown as Record<string, unknown>, "missing-id"),
			).rejects.toThrow("not found");
		});

		it("expires a pending confirmation after TTL", async () => {
			// Insert a pending confirmation with created_at far in the past (>5 minutes ago)
			const sixMinutesAgo = new Date(Date.now() - 6 * 60 * 1000).toISOString();
			const mockRun = vi.fn().mockResolvedValue({});
			mockDb.prepare.mockReturnValueOnce({
				bind: vi.fn().mockReturnValue({
					first: vi.fn().mockResolvedValue({
						id: "conf-expired",
						status: "pending",
						created_at: sixMinutesAgo,
					}),
				}),
			});
			// Second prepare call is for the UPDATE to set status = 'expired'
			mockDb.prepare.mockReturnValueOnce({
				bind: vi.fn().mockReturnValue({
					run: mockRun,
				}),
			});

			const result = await pollConfirmation(
				mockEnv as unknown as Record<string, unknown>,
				"conf-expired",
			);
			expect(result.status).toBe("expired");
			// Should have updated the record in D1
			expect(mockDb.prepare).toHaveBeenCalledWith(
				expect.stringContaining("UPDATE pending_confirmations"),
			);
		});
	});

	describe("HITL enrichment", () => {
		it("includes OWASP category in Telegram message", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true, result: { message_id: 50 } }),
			});

			await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
				toolName: "send_email",
				args: { to: "user@example.com", subject: "Test" },
				requestId: "req-010",
				sessionId: "session-010",
			});

			const body = JSON.parse((mockFetch.mock.calls[0]?.[1] as RequestInit).body as string);
			// send_email has owaspCategory: "data-write" in DEFAULT_TOOL_POLICY
			expect(body.text).toContain("data-write");
		});

		it("shows WRITE direction for write tools", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true, result: { message_id: 51 } }),
			});

			await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
				toolName: "send_email",
				args: { to: "user@example.com", body: "content" },
				requestId: "req-011",
				sessionId: "session-011",
			});

			const body = JSON.parse((mockFetch.mock.calls[0]?.[1] as RequestInit).body as string);
			expect(body.text).toContain("WRITE");
		});

		it("truncates args to 100 chars per value", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true, result: { message_id: 52 } }),
			});

			const longValue = "X".repeat(200);
			await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
				toolName: "send_email",
				args: { to: "user@example.com", body: longValue },
				requestId: "req-012",
				sessionId: "session-012",
			});

			const body = JSON.parse((mockFetch.mock.calls[0]?.[1] as RequestInit).body as string);
			// The full 200-char value should NOT appear in the message
			expect(body.text).not.toContain(longValue);
			// But the first 100 chars should
			expect(body.text).toContain(longValue.slice(0, 100));
		});

		it("limits displayed args to 5 entries", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ ok: true, result: { message_id: 53 } }),
			});

			const manyArgs: Record<string, string> = {};
			for (let i = 0; i < 10; i++) {
				manyArgs[`arg_${i}`] = `value_${i}`;
			}

			await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
				toolName: "send_email",
				args: manyArgs,
				requestId: "req-013",
				sessionId: "session-013",
			});

			const body = JSON.parse((mockFetch.mock.calls[0]?.[1] as RequestInit).body as string);
			// First 5 args should be present
			expect(body.text).toContain("arg_0");
			expect(body.text).toContain("arg_4");
			// Args beyond 5 should NOT be present
			expect(body.text).not.toContain("arg_5");
			expect(body.text).not.toContain("arg_9");
		});
	});
});
