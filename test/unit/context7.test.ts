import { describe, expect, it, vi } from "vitest";
import {
	type Context7Deps,
	QueryLibraryDocsSchema,
	ResolveLibraryIdSchema,
	queryLibraryDocs,
	queryLibraryDocsTool,
	resolveLibraryId,
	resolveLibraryIdTool,
} from "../../src/tools/context7";

/** DI mock — replaces real callExternalTool with a vi.fn() */
function makeMockDeps(): Context7Deps & { callTool: ReturnType<typeof vi.fn> } {
	return { callTool: vi.fn() };
}

describe("Context7 Tools", () => {
	describe("ResolveLibraryIdSchema", () => {
		it("validates correct input", () => {
			const result = ResolveLibraryIdSchema.safeParse({ libraryName: "hono" });
			expect(result.success).toBe(true);
		});

		it("validates input with optional query", () => {
			const result = ResolveLibraryIdSchema.safeParse({
				libraryName: "react",
				query: "routing setup",
			});
			expect(result.success).toBe(true);
		});

		it("rejects empty libraryName", () => {
			const result = ResolveLibraryIdSchema.safeParse({ libraryName: "" });
			expect(result.success).toBe(false);
		});

		it("rejects missing libraryName", () => {
			const result = ResolveLibraryIdSchema.safeParse({});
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
		it("proxies to Context7 with correct args", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({ content: "resolved: /honojs/hono" });

			const result = await resolveLibraryId({ libraryName: "hono" }, undefined, deps);

			expect(deps.callTool).toHaveBeenCalledWith("context7", "resolve-library-id", {
				libraryName: "hono",
			});
			expect(result.content).toBe("resolved: /honojs/hono");
		});

		it("passes optional query to Context7", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({ content: "resolved" });

			await resolveLibraryId({ libraryName: "react", query: "hooks" }, undefined, deps);

			expect(deps.callTool).toHaveBeenCalledWith("context7", "resolve-library-id", {
				libraryName: "react",
				query: "hooks",
			});
		});

		it("omits query when not provided", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({ content: "resolved" });

			await resolveLibraryId({ libraryName: "zod" }, undefined, deps);

			const args = deps.callTool.mock.calls[0]?.[2] as Record<string, unknown>;
			expect(args).not.toHaveProperty("query");
		});
	});

	describe("queryLibraryDocs handler", () => {
		it("proxies to Context7 with correct args", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({ content: "# Hono Docs\n..." });

			const result = await queryLibraryDocs(
				{ libraryId: "/honojs/hono", query: "middleware" },
				undefined,
				deps,
			);

			expect(deps.callTool).toHaveBeenCalledWith("context7", "get-library-docs", {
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

			expect(deps.callTool).toHaveBeenCalledWith("context7", "get-library-docs", {
				libraryId: "/vercel/next.js",
				query: "routing",
				tokens: 10000,
			});
		});

		it("omits tokens when not provided", async () => {
			const deps = makeMockDeps();
			deps.callTool.mockResolvedValueOnce({ content: "docs" });

			await queryLibraryDocs({ libraryId: "/test/lib", query: "test" }, undefined, deps);

			const args = deps.callTool.mock.calls[0]?.[2] as Record<string, unknown>;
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
			expect(queryLibraryDocsTool.summarizable).toBe(true);
		});
	});
});
