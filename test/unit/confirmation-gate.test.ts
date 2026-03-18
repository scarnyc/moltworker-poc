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
	});
});
