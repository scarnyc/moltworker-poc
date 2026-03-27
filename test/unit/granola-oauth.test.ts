import { describe, expect, it, vi } from "vitest";
import { refreshGranolaToken } from "../../src/services/granola-oauth";
import * as networkPolicy from "../../src/security/network-policy";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);
const validateSpy = vi.spyOn(networkPolicy, "validateEgressUrl");

describe("refreshGranolaToken", () => {
	it("exchanges refresh token for new access token", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				access_token: "new-access-token",
				expires_in: 3600,
				token_type: "Bearer",
			}),
		});

		const result = await refreshGranolaToken({
			clientId: "client-123",
			refreshToken: "refresh-abc",
		});

		expect(result.accessToken).toBe("new-access-token");
		expect(result.expiresIn).toBe(3600);

		const body = mockFetch.mock.calls[0][1].body;
		expect(body).toContain("grant_type=refresh_token");
		expect(body).toContain("client_id=client-123");
		expect(body).toContain("refresh_token=refresh-abc");
	});

	it("does not include client_secret (public client)", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				access_token: "tok",
				expires_in: 3600,
				token_type: "Bearer",
			}),
		});

		await refreshGranolaToken({
			clientId: "c",
			refreshToken: "r",
		});

		const body = mockFetch.mock.calls[0][1].body;
		expect(body).not.toContain("client_secret");
	});

	it("throws on non-200 response with error code", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 400,
			text: async () => JSON.stringify({ error: "invalid_grant" }),
		});

		await expect(refreshGranolaToken({ clientId: "c", refreshToken: "bad" })).rejects.toThrow(
			"Granola OAuth refresh failed: invalid_grant",
		);
	});

	it("throws with HTTP status when body is not JSON", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 503,
			text: async () => "Service Unavailable",
		});

		await expect(refreshGranolaToken({ clientId: "c", refreshToken: "r" })).rejects.toThrow(
			"Granola OAuth refresh failed: HTTP 503",
		);
	});

	it("posts to Granola token endpoint", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				access_token: "tok",
				expires_in: 3600,
				token_type: "Bearer",
			}),
		});

		await refreshGranolaToken({ clientId: "c", refreshToken: "r" });

		expect(mockFetch.mock.calls[0][0]).toBe("https://mcp-auth.granola.ai/oauth2/token");
		expect(mockFetch.mock.calls[0][1].method).toBe("POST");
		expect(mockFetch.mock.calls[0][1].headers["Content-Type"]).toBe(
			"application/x-www-form-urlencoded",
		);
	});

	it("calls validateEgressUrl before fetch", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
		});

		await refreshGranolaToken({ clientId: "c", refreshToken: "r" });

		expect(validateSpy).toHaveBeenCalledWith("https://mcp-auth.granola.ai/oauth2/token");
	});

	it("returns newRefreshToken when server rotates refresh token", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				access_token: "new-at",
				expires_in: 3600,
				token_type: "Bearer",
				refresh_token: "rotated-rt",
			}),
		});

		const result = await refreshGranolaToken({ clientId: "c", refreshToken: "r" });

		expect(result.newRefreshToken).toBe("rotated-rt");
	});

	it("omits newRefreshToken when server does not rotate", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ access_token: "at", expires_in: 3600, token_type: "Bearer" }),
		});

		const result = await refreshGranolaToken({ clientId: "c", refreshToken: "r" });

		expect(result.newRefreshToken).toBeUndefined();
	});
});
