import { beforeEach, describe, expect, it, vi } from "vitest";
import { callExternalTool } from "../../src/mcp-client/client";
import { EXTERNAL_MCP_SERVERS, getExternalServer } from "../../src/mcp-client/external-servers";

describe("MCP Client Gateway", () => {
	describe("external-servers registry", () => {
		it("has context7 server configured", () => {
			const server = getExternalServer("context7");
			expect(server).toBeDefined();
			expect(server?.url).toBe("https://mcp.context7.com/mcp");
			expect(server?.service).toBe("external:context7");
			expect(server?.timeout).toBe(15_000);
		});

		it("returns undefined for unknown servers", () => {
			expect(getExternalServer("unknown-server")).toBeUndefined();
		});

		it("all servers have required fields", () => {
			for (const server of EXTERNAL_MCP_SERVERS) {
				expect(server.name).toBeTruthy();
				expect(server.url).toMatch(/^https:\/\//);
				expect(server.service).toBeTruthy();
			}
		});
	});

	describe("callExternalTool", () => {
		const mockFetch = vi.fn();

		beforeEach(() => {
			vi.clearAllMocks();
		});

		it("returns error for unknown server", async () => {
			const result = await callExternalTool("nonexistent", "some-tool", {}, { fetch: mockFetch });
			expect(result.isError).toBe(true);
			expect(result.content).toContain("Unknown external MCP server");
		});

		it("sends correct JSON-RPC 2.0 request", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					jsonrpc: "2.0",
					id: "test-id",
					result: {
						content: [{ type: "text", text: "Hello from Context7" }],
					},
				}),
			});

			await callExternalTool(
				"context7",
				"resolve-library-id",
				{ libraryName: "hono" },
				{ fetch: mockFetch },
			);

			expect(mockFetch).toHaveBeenCalledTimes(1);
			const [url, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
			expect(url).toBe("https://mcp.context7.com/mcp");
			expect(opts.method).toBe("POST");

			const body = JSON.parse(opts.body as string);
			expect(body.jsonrpc).toBe("2.0");
			expect(body.method).toBe("tools/call");
			expect(body.params.name).toBe("resolve-library-id");
			expect(body.params.arguments).toEqual({ libraryName: "hono" });
		});

		it("sets correct headers", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					jsonrpc: "2.0",
					id: "test",
					result: { content: [{ type: "text", text: "ok" }] },
				}),
			});

			await callExternalTool("context7", "test-tool", {}, { fetch: mockFetch });

			const [, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
			const headers = opts.headers as Record<string, string>;
			expect(headers["Content-Type"]).toBe("application/json");
			expect(headers.Accept).toBe("application/json");
		});

		it("extracts text content from MCP response", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					jsonrpc: "2.0",
					id: "test",
					result: {
						content: [
							{ type: "text", text: "Part 1" },
							{ type: "text", text: "Part 2" },
						],
					},
				}),
			});

			const result = await callExternalTool("context7", "test-tool", {}, { fetch: mockFetch });
			expect(result.isError).toBeUndefined();
			expect(result.content).toBe("Part 1\nPart 2");
		});

		it("handles JSON-RPC error responses", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					jsonrpc: "2.0",
					id: "test",
					error: { code: -32602, message: "Unknown tool: bad-tool" },
				}),
			});

			const result = await callExternalTool("context7", "bad-tool", {}, { fetch: mockFetch });
			expect(result.isError).toBe(true);
			expect(result.content).toContain("-32602");
			expect(result.content).toContain("Unknown tool: bad-tool");
		});

		it("handles HTTP error responses", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 500,
				statusText: "Internal Server Error",
			});

			const result = await callExternalTool("context7", "test-tool", {}, { fetch: mockFetch });
			expect(result.isError).toBe(true);
			expect(result.content).toContain("500");
		});

		it("handles network errors gracefully", async () => {
			mockFetch.mockRejectedValueOnce(new Error("Connection refused"));

			const result = await callExternalTool("context7", "test-tool", {}, { fetch: mockFetch });
			expect(result.isError).toBe(true);
			expect(result.content).toContain("Connection refused");
		});

		it("handles timeout via AbortController", async () => {
			// DOMException's name property is read-only — use the constructor to set it
			const abortError = new DOMException("The operation was aborted", "AbortError");

			mockFetch.mockRejectedValueOnce(abortError);

			const result = await callExternalTool("context7", "test-tool", {}, { fetch: mockFetch });
			expect(result.isError).toBe(true);
			expect(result.content).toContain("timed out");
		});

		it("falls back to JSON.stringify when no content array", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					jsonrpc: "2.0",
					id: "test",
					result: { someField: "value" },
				}),
			});

			const result = await callExternalTool("context7", "test-tool", {}, { fetch: mockFetch });
			expect(result.content).toContain("someField");
			expect(result.content).toContain("value");
		});

		it("returns 'No content returned' when content array has no text", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					jsonrpc: "2.0",
					id: "test",
					result: {
						content: [{ type: "image", data: "abc" }],
					},
				}),
			});

			const result = await callExternalTool("context7", "test-tool", {}, { fetch: mockFetch });
			expect(result.content).toBe("No content returned");
		});

		it("passes AbortSignal to fetch", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					jsonrpc: "2.0",
					id: "test",
					result: { content: [{ type: "text", text: "ok" }] },
				}),
			});

			await callExternalTool("context7", "test-tool", {}, { fetch: mockFetch });

			const [, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
			expect(opts.signal).toBeDefined();
			expect(opts.signal).toBeInstanceOf(AbortSignal);
		});
	});
});
