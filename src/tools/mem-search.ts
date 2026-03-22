/**
 * mem_search MCP tool — cross-agent memory search.
 *
 * Searches the shared D1+Vectorize memory index for entries
 * from both OpenClaw and Claude Code memories.
 */

import { z } from "zod";
import type { AiBinding, VectorizeBinding } from "../memory/embeddings";
import { MemorySourceSchema } from "../memory/schemas";
import { hybridSearch } from "../memory/search";
import type { Env } from "../types";

export const MemSearchSchema = z.object({
	query: z.string().min(1, "Search query is required").max(1000),
	source: MemorySourceSchema.optional(),
	limit: z.number().int().min(1).max(20).default(5),
});

export async function memSearch(
	args: z.infer<typeof MemSearchSchema>,
	env: Pick<Env, "DB"> & { AI?: AiBinding; VECTORIZE?: VectorizeBinding },
): Promise<{ content: string }> {
	const input = MemSearchSchema.parse(args);

	const results = await hybridSearch(
		env.DB,
		{ query: input.query, source: input.source, limit: input.limit },
		(env as Record<string, unknown>).AI as AiBinding | undefined,
		(env as Record<string, unknown>).VECTORIZE as VectorizeBinding | undefined,
	);

	if (results.length === 0) {
		return {
			content: JSON.stringify({ results: [], message: "No matching memory entries found." }),
		};
	}

	// Return summarized results (content truncated for tool response)
	// Omit file_path — agent doesn't need internal R2 key structure (LOW-2)
	const summarized = results.map((r) => ({
		id: r.id,
		source: r.source,
		title: r.title,
		content: r.content.slice(0, 2000),
		score: Math.round(r.score * 10000) / 10000,
		indexed_at: r.indexed_at,
	}));

	return { content: JSON.stringify({ results: summarized, total: results.length }) };
}

export const memSearchTool = {
	name: "mem_search",
	description:
		"Search shared long-term memory across both OpenClaw and Claude Code. Returns relevant memory entries ranked by hybrid FTS+semantic search.",
	inputSchema: MemSearchSchema,
	requiresHitl: false as const,
	handler: memSearch,
};
