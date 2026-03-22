import { describe, expect, it, vi } from "vitest";
import {
	checkConfirmation,
	checkConfirmationTool,
	CheckConfirmationSchema,
} from "../../src/tools/check-confirmation";

function makeDb(
	status = "approved",
	createdAt = new Date().toISOString(),
	resolvedAt: string | null = status !== "pending" ? new Date().toISOString() : null,
) {
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				first: vi.fn().mockResolvedValue({
					status,
					tool_name: "send_email",
					created_at: createdAt,
					resolved_at: resolvedAt,
				}),
			}),
		}),
	};
}

function makeEmptyDb() {
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				first: vi.fn().mockResolvedValue(null),
			}),
		}),
	};
}

describe("check_confirmation tool", () => {
	describe("schema validation", () => {
		it("accepts valid confirmation IDs", () => {
			expect(CheckConfirmationSchema.safeParse({ confirmation_id: "conf-abc123" }).success).toBe(
				true,
			);
			expect(
				CheckConfirmationSchema.safeParse({ confirmation_id: "conf-ABCDEF0123456789" }).success,
			).toBe(true);
		});

		it("rejects invalid confirmation ID formats", () => {
			expect(CheckConfirmationSchema.safeParse({ confirmation_id: "invalid" }).success).toBe(
				false,
			);
			expect(CheckConfirmationSchema.safeParse({ confirmation_id: "" }).success).toBe(false);
			expect(
				CheckConfirmationSchema.safeParse({ confirmation_id: "conf-abc!@#" }).success,
			).toBe(false);
			expect(
				CheckConfirmationSchema.safeParse({ confirmation_id: "conf-" }).success,
			).toBe(false);
		});

		it("rejects missing confirmation_id", () => {
			expect(CheckConfirmationSchema.safeParse({}).success).toBe(false);
		});
	});

	describe("checkConfirmation function", () => {
		it("returns approved status for approved confirmation", async () => {
			const result = await checkConfirmation(
				{ DB: makeDb("approved") } as unknown as Record<string, unknown>,
				{ confirmation_id: "conf-abc123" },
			);
			expect(result.status).toBe("approved");
			expect(result.tool_name).toBe("send_email");
			expect(result.resolved_at).not.toBeNull();
		});

		it("returns pending for pending confirmation within TTL", async () => {
			const result = await checkConfirmation(
				{ DB: makeDb("pending") } as unknown as Record<string, unknown>,
				{ confirmation_id: "conf-abc123" },
			);
			expect(result.status).toBe("pending");
			expect(result.resolved_at).toBeNull();
		});

		it("returns denied for denied confirmation", async () => {
			const result = await checkConfirmation(
				{ DB: makeDb("denied") } as unknown as Record<string, unknown>,
				{ confirmation_id: "conf-abc123" },
			);
			expect(result.status).toBe("denied");
		});

		it("returns expired for pending confirmation past TTL", async () => {
			const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
			const result = await checkConfirmation(
				{ DB: makeDb("pending", tenMinutesAgo) } as unknown as Record<string, unknown>,
				{ confirmation_id: "conf-abc123" },
			);
			expect(result.status).toBe("expired");
			expect(result.resolved_at).toBeNull();
		});

		it("throws for non-existent confirmation", async () => {
			await expect(
				checkConfirmation(
					{ DB: makeEmptyDb() } as unknown as Record<string, unknown>,
					{ confirmation_id: "conf-nonexistent" },
				),
			).rejects.toThrow("not found");
		});
	});

	describe("checkConfirmationTool handler", () => {
		it("returns JSON-stringified result", async () => {
			const env = { DB: makeDb("approved") };
			const result = await checkConfirmationTool.handler(
				{ confirmation_id: "conf-abc123" },
				env as unknown as Record<string, unknown>,
			);
			const parsed = JSON.parse(result.content);
			expect(parsed.status).toBe("approved");
			expect(parsed.tool_name).toBe("send_email");
		});

		it("has correct tool metadata", () => {
			expect(checkConfirmationTool.name).toBe("check_confirmation");
			expect(checkConfirmationTool.requiresHitl).toBe(false);
			expect(checkConfirmationTool.description).toContain("confirmation");
		});
	});
});
