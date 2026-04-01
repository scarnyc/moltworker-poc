import { z } from "zod";
import { callExternalTool } from "../mcp-client/client";
import type { ToolResult } from "./registry";

/**
 * Context7 MCP tools — live library documentation for code tasks.
 *
 * These proxy through the Worker's MCP client gateway to Context7's
 * remote endpoint (https://mcp.context7.com/mcp). Security pipeline applies
 * via the standard MCP handler (audit, rate limiting, loop guard, tool policy,
 * credential/PII filtering, injection scan).
 *
 * Tool names are mapped from Context7's kebab-case to our snake_case,
 * with `get-library-docs` renamed to `query_library_docs` to better
 * reflect the search semantics:
 *   resolve-library-id → resolve_library_id
 *   query-docs         → query_library_docs
 */

/** Server name constant — single source of truth, matches external-servers.ts registry. */
export const CONTEXT7_SERVER = "context7" as const;

export const ResolveLibraryIdSchema = z.object({
	libraryName: z
		.string()
		.min(1, "Library name is required")
		.describe("Library name to search for (e.g., 'hono', 'react', 'zod')"),
	query: z
		.string()
		.min(1, "Query context is required")
		.describe("Context about what you need help with, used to rank results"),
});

export const QueryLibraryDocsSchema = z.object({
	libraryId: z
		.string()
		.min(1, "Library ID is required")
		.describe("Context7-compatible library ID (e.g., '/mongodb/docs', '/vercel/next.js')"),
	query: z
		.string()
		.min(1, "Query is required")
		.describe("Specific question or topic to search documentation for"),
	tokens: z
		.number()
		.int()
		.min(100)
		.max(50000)
		.optional()
		.describe("Max tokens of documentation to retrieve (default: 5000)"),
});

/**
 * DI boundary for testing — inject a mock to avoid real HTTP calls.
 * remoteName uses Context7's native naming (e.g., "resolve-library-id", not our snake_case alias).
 */
export interface Context7Deps {
	callTool: (remoteName: string, args: Record<string, unknown>) => Promise<ToolResult>;
}

const defaultDeps: Context7Deps = {
	callTool: (remoteName, args) => callExternalTool(CONTEXT7_SERVER, remoteName, args),
};

export async function resolveLibraryId(
	args: z.infer<typeof ResolveLibraryIdSchema>,
	_env?: unknown,
	deps: Context7Deps = defaultDeps,
): Promise<ToolResult> {
	const input = ResolveLibraryIdSchema.parse(args);
	return deps.callTool("resolve-library-id", {
		libraryName: input.libraryName,
		query: input.query,
	});
}

export async function queryLibraryDocs(
	args: z.infer<typeof QueryLibraryDocsSchema>,
	_env?: unknown,
	deps: Context7Deps = defaultDeps,
): Promise<ToolResult> {
	const input = QueryLibraryDocsSchema.parse(args);
	return deps.callTool("query-docs", {
		libraryId: input.libraryId,
		query: input.query,
		...(input.tokens !== undefined ? { tokens: input.tokens } : {}),
	});
}

export const resolveLibraryIdTool = {
	name: "resolve_library_id",
	description:
		"Resolve a package/library name to a Context7-compatible library ID for documentation lookup. Call this before query_library_docs. Both libraryName and query are required.",
	inputSchema: ResolveLibraryIdSchema,
	requiresHitl: false as const,
	summarizable: false as const,
	handler: resolveLibraryId,
};

export const queryLibraryDocsTool = {
	name: "query_library_docs",
	description:
		"Fetch up-to-date documentation and code examples for a library. Call resolve_library_id first to get the library ID.",
	inputSchema: QueryLibraryDocsSchema,
	requiresHitl: false as const,
	summarizable: false as const,
	handler: queryLibraryDocs,
};
