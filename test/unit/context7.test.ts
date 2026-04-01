import { describe, expect, it, vi } from "vitest";
import {
	CONTEXT7_SERVER,
	type Context7Deps,
	QueryLibraryDocsSchema,
	ResolveLibraryIdSchema,
	queryLibraryDocs,
	queryLibraryDocsTool,
	resolveLibraryId,
	resolveLibraryIdTool,
} from "../../src/tools/context7";
import { getExternalServer } from "../../src/mcp-client/external-servers";

/** DI mock — narrowed interface: just (remoteName, args) since server is bound in default deps */
function makeMockDeps(): Context7Deps & { callTool: ReturnType<typeof vi.fn> } {
	return { callTool: vi.fn() };
}

describe("Context7 Tools", () => {
	describe("CONTEXT7_SERVER constant", () => {
		it("matches a registered external server", () => {
			const server = getExternalServer(CONTEXT7_SERVER);
			expect(server).toBeDefined();
			expect(server?.name).toBe(CONTEXT7_SERVER);
		});
	});

	describe("ResolveLibraryIdSchema", () => {
		it("validates correct input with both required fields", () => {
			const result = ResolveLibraryIdSchema.safeParse({
				libraryName: "hono",
				query: "middleware setup",
			});
			expect(result.success).toBe(true);
		});

		it("validates input with required query", () => {
			const result = ResolveLibraryIdSchema.safeParse({
				libraryName: "react",
				query: "routing setup",
			});
			expect(result.success).toBe(true);
		});

		it("rejects empty libraryName", () => {
			const result = ResolveLibraryIdSchema.safeParse({ libraryName: "", query: "test" });
			expect(result.success).toBe(false);
		});

		it("rejects missing libraryName", () => {
			const result = ResolveLibraryIdSchema.safeParse({ query: "test" });
			expect(result.success).toBe(false);
		});

		it("rejects missing query (required by Context7)", () => {
			const result = ResolveLibraryIdSchema.safeParse({ libraryName: "hono" });
			expect(result.success).toBe(false);
		});

		it("rejects empty query", () => {
			const result = ResolveLibraryIdSchema.safeParse({ libraryName: "hono", query: "" });
			expect(result.success).toBe(false);
		});
	});

	describe("QueryLibraryDocsSchema", () => {
		it("validates correct input", () => {
			const result = QueryLibraryDocsSchema.safeParse({
				libraryId: "/honojs/hono",
				query: "middleware setup",
			});
			expect(result.success).toBe(true);
		});

		it("validates input with optional tokens", () => {
			const result = QueryLibraryDocsSchema.safeParse({
				libraryId: "/vercel/next.js",
				query: "app router",
				tokens: 10000,
			});
			expect(result.success).toBe(true);
		});

		it("rejects empty libraryId", () => {
			const result = QueryLibraryDocsSchema.safeParse({ libraryId: "", query: "test" });
			expect(result.success).toBe(false);
		});

		it("rejects empty query", () => {
			const result = QueryLibraryDocsSchema.safeParse({ libraryId: "/test/lib", query: "" });
			expect(result.success).toBe(false);
		});

		it("rejects tokens below minimum (100)", () => {
			const result = QueryLibraryDocsSchema.safeParse({
				libraryId: "/test/lib",
				query: "test",
				tokens: 50,
			});
			expect(result.success).toBe(false);
		});

		it("rejects tokens above maximum (50000)", () => {
			const result = QueryLibraryDocsSchema.safeParse({
				libraryId: "/test/lib",
				query: "test",
				tokens: 100000,
			});
			expect(result.success).toBe(false);
		});

		it("rejects non-integer tokens", () => {
			const result = QueryLibraryDocsSchema.safeParse({
				libraryId: "/test/lib",
				query: "test",
				tokens: 5000.5,
			});
			expect(result.success).toBe(false);
		});
	});

	describe("resolveLibraryId handler", () => {
		it("proxies to Context7 with correct remote tool name", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({ content: "resolved: /honojs/hono" });

			const result = await resolveLibraryId(
				{ libraryName: "hono", query: "middleware" },
				undefined,
				deps,
			);

			expect(deps.callTool).toHaveBeenCalledWith("resolve-library-id", {
				libraryName: "hono",
				query: "middleware",
			});
			expect(result.content).toBe("resolved: /honojs/hono");
		});

		it("always passes query to Context7 (required param)", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({ content: "resolved" });

			await resolveLibraryId({ libraryName: "react", query: "hooks" }, undefined, deps);

			const args = deps.callTool.mock.calls[0]?.[1] as Record<string, unknown>;
			expect(args).toHaveProperty("query", "hooks");
		});

		it("throws ZodError on invalid input", async () => {
			const deps = makeMockDeps();
			await expect(
				resolveLibraryId({ libraryName: "" } as never, undefined, deps),
			).rejects.toThrow();
			expect(deps.callTool).not.toHaveBeenCalled();
		});

		it("throws ZodError when query is missing", async () => {
			const deps = makeMockDeps();
			await expect(
				resolveLibraryId({ libraryName: "hono" } as never, undefined, deps),
			).rejects.toThrow();
			expect(deps.callTool).not.toHaveBeenCalled();
		});
	});

	describe("queryLibraryDocs handler", () => {
		it("proxies to Context7 with correct remote tool name (query-docs)", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({ content: "# Hono Docs\n..." });

			const result = await queryLibraryDocs(
				{ libraryId: "/honojs/hono", query: "middleware" },
				undefined,
				deps,
			);

			expect(deps.callTool).toHaveBeenCalledWith("query-docs", {
				libraryId: "/honojs/hono",
				query: "middleware",
			});
			expect(result.content).toContain("Hono Docs");
		});

		it("passes optional tokens to Context7", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({ content: "docs" });

			await queryLibraryDocs(
				{ libraryId: "/vercel/next.js", query: "routing", tokens: 10000 },
				undefined,
				deps,
			);

			expect(deps.callTool).toHaveBeenCalledWith("query-docs", {
				libraryId: "/vercel/next.js",
				query: "routing",
				tokens: 10000,
			});
		});

		it("omits tokens when not provided (calls query-docs)", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({ content: "docs" });

			await queryLibraryDocs({ libraryId: "/test/lib", query: "test" }, undefined, deps);

			expect(deps.callTool).toHaveBeenCalledWith("query-docs", {
				libraryId: "/test/lib",
				query: "test",
			});
			const args = deps.callTool.mock.calls[0]?.[1] as Record<string, unknown>;
			expect(args).not.toHaveProperty("tokens");
		});

		it("propagates errors from MCP client", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({
				content: "External MCP server context7 timed out",
				isError: true,
			});

			const result = await queryLibraryDocs(
				{ libraryId: "/test/lib", query: "test" },
				undefined,
				deps,
			);

			expect(result.isError).toBe(true);
			expect(result.content).toContain("timed out");
		});

		it("throws ZodError on invalid input", async () => {
			const deps = makeMockDeps();
			await expect(
				queryLibraryDocs({ libraryId: "", query: "test" } as never, undefined, deps),
			).rejects.toThrow();
			expect(deps.callTool).not.toHaveBeenCalled();
		});
	});

	describe("tool definitions", () => {
		it("resolveLibraryIdTool has correct metadata", () => {
			expect(resolveLibraryIdTool.name).toBe("resolve_library_id");
			expect(resolveLibraryIdTool.requiresHitl).toBe(false);
			expect(resolveLibraryIdTool.summarizable).toBe(false);
		});

		it("queryLibraryDocsTool has correct metadata", () => {
			expect(queryLibraryDocsTool.name).toBe("query_library_docs");
			expect(queryLibraryDocsTool.requiresHitl).toBe(false);
			expect(queryLibraryDocsTool.summarizable).toBe(false);
		});
	});
});
