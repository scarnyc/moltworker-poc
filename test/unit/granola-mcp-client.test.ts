import { beforeEach, describe, expect, it, vi } from "vitest";
import { GranolaMcpClient } from "../../src/services/granola-mcp-client";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function makeHeaders(obj: Record<string, string>) {
	return { get: (key: string) => obj[key] || null };
}

function okJsonResponse(body: unknown, extraHeaders: Record<string, string> = {}) {
	return {
		ok: true,
		status: 200,
		headers: makeHeaders({ "Content-Type": "application/json", ...extraHeaders }),
		json: async () => body,
		text: async () => JSON.stringify(body),
	};
}

function sseResponse(events: string, extraHeaders: Record<string, string> = {}) {
	return {
		ok: true,
		status: 200,
		headers: makeHeaders({ "Content-Type": "text/event-stream", ...extraHeaders }),
		text: async () => events,
	};
}

function errorResponse(status: number, statusText: string, body = "") {
	return {
		ok: false,
		status,
		statusText,
		headers: makeHeaders({}),
		text: async () => body,
	};
}

const mockGetToken = vi.fn().mockResolvedValue("test-oauth-token");

describe("GranolaMcpClient", () => {
	let client: GranolaMcpClient;

	beforeEach(() => {
		vi.clearAllMocks();
		client = new GranolaMcpClient(mockGetToken);
	});

	describe("initialization", () => {
		it("sends initialize request on first callTool", async () => {
			// Initialize response
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-123" },
				),
			);
			// Initialized notification (202)
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// tools/call response
			mockFetch.mockResolvedValueOnce(
				okJsonResponse({ jsonrpc: "2.0", id: "call", result: { meetings: [] } }),
			);

			await client.callTool("list_meetings", {});

			// First call is initialize
			const initBody = JSON.parse(mockFetch.mock.calls[0][1].body);
			expect(initBody.method).toBe("initialize");

			// Second call is initialized notification
			const notifBody = JSON.parse(mockFetch.mock.calls[1][1].body);
			expect(notifBody.method).toBe("notifications/initialized");

			// Third call is tools/call
			const toolBody = JSON.parse(mockFetch.mock.calls[2][1].body);
			expect(toolBody.method).toBe("tools/call");
			expect(toolBody.params.name).toBe("list_meetings");
		});

		it("captures Mcp-Session-Id from initialize response", async () => {
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-456" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			mockFetch.mockResolvedValueOnce(okJsonResponse({ jsonrpc: "2.0", id: "call", result: {} }));

			await client.callTool("test_tool", {});

			// tools/call should include session ID
			const toolHeaders = mockFetch.mock.calls[2][1].headers;
			expect(toolHeaders["Mcp-Session-Id"]).toBe("session-456");
		});

		it("skips session ID if server doesn't provide one", async () => {
			mockFetch.mockResolvedValueOnce(
				okJsonResponse({ jsonrpc: "2.0", id: "init", result: { capabilities: {} } }),
			);
			// No initialized notification since no session ID
			mockFetch.mockResolvedValueOnce(okJsonResponse({ jsonrpc: "2.0", id: "call", result: {} }));

			await client.callTool("test_tool", {});
			expect(mockFetch).toHaveBeenCalledTimes(2);
		});
	});

	describe("tools/call", () => {
		// Helper to set up initialized client
		function setupInitializedClient() {
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-abc" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
		}

		it("passes tool name and arguments", async () => {
			setupInitializedClient();
			mockFetch.mockResolvedValueOnce(
				okJsonResponse({ jsonrpc: "2.0", id: "call", result: { meetings: [{ id: "m1" }] } }),
			);

			const result = await client.callTool("list_meetings", { time_range: "last_week" });
			expect(result).toEqual({ meetings: [{ id: "m1" }] });

			const toolBody = JSON.parse(mockFetch.mock.calls[2][1].body);
			expect(toolBody.params.arguments.time_range).toBe("last_week");
		});

		it("includes Authorization header with token", async () => {
			setupInitializedClient();
			mockFetch.mockResolvedValueOnce(okJsonResponse({ jsonrpc: "2.0", id: "call", result: {} }));

			await client.callTool("test_tool", {});

			const toolHeaders = mockFetch.mock.calls[2][1].headers;
			expect(toolHeaders.Authorization).toBe("Bearer test-oauth-token");
		});
	});

	describe("SSE response parsing", () => {
		function setupInitializedClient() {
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-sse" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
		}

		it("parses SSE response with JSON-RPC result", async () => {
			setupInitializedClient();
			const sseText = `data: ${JSON.stringify({ jsonrpc: "2.0", id: "call", result: { answer: "yes" } })}\n\n`;
			mockFetch.mockResolvedValueOnce(sseResponse(sseText));

			const result = await client.callTool("query", { query: "test" });
			expect(result).toEqual({ answer: "yes" });
		});

		it("handles SSE with multiple events (skips non-result)", async () => {
			setupInitializedClient();
			const sseText = [
				`data: ${JSON.stringify({ jsonrpc: "2.0", method: "some_notification" })}\n`,
				"\n",
				`data: ${JSON.stringify({ jsonrpc: "2.0", id: "call", result: { data: "found" } })}\n`,
				"\n",
			].join("");
			mockFetch.mockResolvedValueOnce(sseResponse(sseText));

			const result = await client.callTool("query", {});
			expect(result).toEqual({ data: "found" });
		});

		it("throws on SSE with JSON-RPC error", async () => {
			setupInitializedClient();
			const sseText = `data: ${JSON.stringify({ jsonrpc: "2.0", id: "call", error: { code: -32000, message: "Tool failed" } })}\n\n`;
			mockFetch.mockResolvedValueOnce(sseResponse(sseText));

			await expect(client.callTool("bad_tool", {})).rejects.toThrow(/Tool failed/);
		});
	});

	describe("session expiry", () => {
		it("re-initializes on 404 and retries once", async () => {
			// First init
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-old" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// tools/call gets 404 (session expired)
			mockFetch.mockResolvedValueOnce(errorResponse(404, "Not Found"));
			// Re-init
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init2", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-new" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// Retry tools/call succeeds
			mockFetch.mockResolvedValueOnce(
				okJsonResponse({ jsonrpc: "2.0", id: "call", result: { ok: true } }),
			);

			const result = await client.callTool("test_tool", {});
			expect(result).toEqual({ ok: true });
			expect(mockFetch).toHaveBeenCalledTimes(6);
		});
	});

	describe("auth failure", () => {
		it("throws immediately on 401 without onTokenRefresh", async () => {
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-auth" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			mockFetch.mockResolvedValueOnce(errorResponse(401, "Unauthorized", "token_expired"));

			await expect(client.callTool("test", {})).rejects.toThrow(/auth failed.*401/);
			expect(mockFetch).toHaveBeenCalledTimes(3);
		});
	});

	describe("token refresh on 401", () => {
		it("refreshes token and retries on 401 when onTokenRefresh is provided", async () => {
			const mockRefresh = vi.fn().mockResolvedValue("refreshed-token");
			const refreshClient = new GranolaMcpClient(
				vi
					.fn()
					.mockResolvedValueOnce("old-token")
					.mockResolvedValueOnce("refreshed-token")
					.mockResolvedValueOnce("refreshed-token"),
				mockRefresh,
			);

			// First init succeeds
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-r1" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// First tools/call gets 401
			mockFetch.mockResolvedValueOnce(errorResponse(401, "Unauthorized", "expired"));
			// Re-init after refresh
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init2", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-r2" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// Retry tools/call succeeds
			mockFetch.mockResolvedValueOnce(
				okJsonResponse({ jsonrpc: "2.0", id: "call", result: { ok: true } }),
			);

			const result = await refreshClient.callTool("test_tool", {});
			expect(result).toEqual({ ok: true });
			expect(mockRefresh).toHaveBeenCalledTimes(1);
		});

		it("throws if refresh also results in 401", async () => {
			const mockRefresh = vi.fn().mockResolvedValue("still-bad-token");
			const refreshClient = new GranolaMcpClient(
				vi.fn().mockResolvedValue("bad-token"),
				mockRefresh,
			);

			// First init succeeds
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-f1" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// First tools/call gets 401
			mockFetch.mockResolvedValueOnce(errorResponse(401, "Unauthorized", "expired"));
			// Re-init after refresh
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init2", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-f2" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// Retry tools/call also gets 401 — should not retry again
			mockFetch.mockResolvedValueOnce(errorResponse(401, "Unauthorized", "still expired"));

			await expect(refreshClient.callTool("test_tool", {})).rejects.toThrow(/auth failed.*401/);
			expect(mockRefresh).toHaveBeenCalledTimes(1);
		});

		it("resets refreshAttempted when onTokenRefresh throws", async () => {
			const mockRefresh = vi.fn().mockRejectedValue(new Error("refresh network error"));
			const refreshClient = new GranolaMcpClient(
				vi.fn().mockResolvedValue("old-token"),
				mockRefresh,
			);

			// First init succeeds
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-t1" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// tools/call gets 401
			mockFetch.mockResolvedValueOnce(errorResponse(401, "Unauthorized", "expired"));

			await expect(refreshClient.callTool("test_tool", {})).rejects.toThrow(
				"refresh network error",
			);
			expect(mockRefresh).toHaveBeenCalledTimes(1);

			// Second attempt should try refresh again (flag was reset by try/finally)
			// Re-init (sessionId was nulled during the 401 handler)
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init3", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-t2" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// tools/call gets 401 again — this time refresh succeeds
			mockFetch.mockResolvedValueOnce(errorResponse(401, "Unauthorized", "expired again"));
			mockRefresh.mockResolvedValueOnce("new-token");
			// After successful refresh: re-init + retry
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init4", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-t3" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// Retry succeeds
			mockFetch.mockResolvedValueOnce(
				okJsonResponse({ jsonrpc: "2.0", id: "call", result: { recovered: true } }),
			);

			const result = await refreshClient.callTool("test_tool", {});
			expect(result).toEqual({ recovered: true });
			expect(mockRefresh).toHaveBeenCalledTimes(2);
		});

		it("refreshes token on 401 during initialize", async () => {
			const mockRefresh = vi.fn().mockResolvedValue("refreshed-token");
			const refreshClient = new GranolaMcpClient(
				vi
					.fn()
					.mockResolvedValueOnce("old-token")
					.mockResolvedValueOnce("refreshed-token")
					.mockResolvedValueOnce("refreshed-token"),
				mockRefresh,
			);

			// First init gets 401
			mockFetch.mockResolvedValueOnce(errorResponse(401, "Unauthorized", "expired"));
			// Re-init after refresh succeeds
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init2", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-ri" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			// tools/call succeeds
			mockFetch.mockResolvedValueOnce(
				okJsonResponse({ jsonrpc: "2.0", id: "call", result: { data: "ok" } }),
			);

			const result = await refreshClient.callTool("test_tool", {});
			expect(result).toEqual({ data: "ok" });
			expect(mockRefresh).toHaveBeenCalledTimes(1);
		});
	});

	describe("JSON-RPC error handling", () => {
		it("throws on JSON-RPC error in JSON response", async () => {
			mockFetch.mockResolvedValueOnce(
				okJsonResponse(
					{ jsonrpc: "2.0", id: "init", result: { capabilities: {} } },
					{ "Mcp-Session-Id": "session-err" },
				),
			);
			mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });
			mockFetch.mockResolvedValueOnce(
				okJsonResponse({
					jsonrpc: "2.0",
					id: "call",
					error: { code: -32602, message: "Invalid params" },
				}),
			);

			await expect(client.callTool("bad_tool", {})).rejects.toThrow(/Invalid params/);
		});
	});
});
