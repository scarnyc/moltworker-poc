import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	FULL_SCOPES,
	READONLY_SCOPES,
	refreshFullScopeToken,
	refreshReadOnlyToken,
} from "../../src/services/google-oauth";

// Mock global fetch
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

describe("Google OAuth", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("READONLY_SCOPES", () => {
		it("includes only read-only Gmail, Calendar, and Drive scopes", () => {
			expect(READONLY_SCOPES).toContain("https://www.googleapis.com/auth/gmail.readonly");
			expect(READONLY_SCOPES).toContain("https://www.googleapis.com/auth/calendar.readonly");
			expect(READONLY_SCOPES).toContain("https://www.googleapis.com/auth/calendar.events.readonly");
			expect(READONLY_SCOPES).toContain("https://www.googleapis.com/auth/drive.readonly");
		});

		it("does NOT include any write scopes", () => {
			for (const scope of READONLY_SCOPES) {
				expect(scope).toMatch(/readonly/);
			}
		});
	});

	describe("FULL_SCOPES", () => {
		it("includes write scopes for Gmail, Calendar", () => {
			expect(FULL_SCOPES).toContain("https://www.googleapis.com/auth/gmail.send");
			expect(FULL_SCOPES).toContain("https://www.googleapis.com/auth/calendar.events");
		});
	});

	describe("refreshReadOnlyToken", () => {
		it("calls Google OAuth with correct params", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					access_token: "ya29.new-readonly-token",
					expires_in: 3600,
					token_type: "Bearer",
				}),
			});

			const result = await refreshReadOnlyToken({
				clientId: "client-id",
				clientSecret: "client-secret",
				refreshToken: "refresh-token-readonly",
			});

			expect(mockFetch).toHaveBeenCalledWith(
				"https://oauth2.googleapis.com/token",
				expect.objectContaining({
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
				}),
			);

			// Verify the body contains readonly scopes
			const callBody = mockFetch.mock.calls[0]?.[1]?.body as string;
			expect(callBody).toContain("gmail.readonly");
			expect(callBody).toContain("calendar.readonly");
			expect(callBody).toContain("drive.readonly");
			expect(callBody).toContain("grant_type=refresh_token");
			expect(callBody).toContain("refresh_token=refresh-token-readonly");

			expect(result).toEqual({
				accessToken: "ya29.new-readonly-token",
				expiresIn: 3600,
			});
		});

		it("throws on OAuth error response", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 401,
				text: async () =>
					JSON.stringify({
						error: "invalid_grant",
						error_description: "Token has been revoked",
					}),
			});

			await expect(
				refreshReadOnlyToken({
					clientId: "client-id",
					clientSecret: "client-secret",
					refreshToken: "bad-token",
				}),
			).rejects.toThrow("Google OAuth refresh failed: invalid_grant");
		});

		it("throws on network error", async () => {
			mockFetch.mockRejectedValueOnce(new Error("Network error"));

			await expect(
				refreshReadOnlyToken({
					clientId: "client-id",
					clientSecret: "client-secret",
					refreshToken: "token",
				}),
			).rejects.toThrow("Network error");
		});
	});

	describe("refreshFullScopeToken", () => {
		it("calls Google OAuth with write scopes", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					access_token: "ya29.full-scope-token",
					expires_in: 3600,
					token_type: "Bearer",
				}),
			});

			const result = await refreshFullScopeToken({
				clientId: "client-id",
				clientSecret: "client-secret",
				refreshToken: "refresh-token-full",
			});

			const callBody = mockFetch.mock.calls[0]?.[1]?.body as string;
			expect(callBody).toContain("gmail.send");
			expect(callBody).toContain("calendar.events");

			expect(result.accessToken).toBe("ya29.full-scope-token");
		});
	});
});
