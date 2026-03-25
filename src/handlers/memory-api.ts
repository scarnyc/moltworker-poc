/**
 * Memory HTTP API — Claude Code write + search interface.
 *
 * POST /api/memory/observe — write observation (ADMIN_API_KEY auth)
 * GET  /api/memory/search  — hybrid FTS5+Vectorize search (ADMIN_API_KEY auth)
 *
 * Security:
 * - All requests validated with ADMIN_API_KEY bearer token
 * - Content scrubbed for credentials + PII before persistence (Invariants #1, #5)
 * - Memory caps enforced (Invariant #4)
 * - All writes audited (Invariant #2)
 */

import type { Context } from "hono";
import type { AiBinding, VectorizeBinding } from "../memory/embeddings";
import { DuplicateEntryError, MemoryQuotaError } from "../memory/errors";
import { indexEntry } from "../memory/indexer";
import { MemoryObserveSchema, MemorySearchQuerySchema } from "../memory/schemas";
import { hybridSearch } from "../memory/search";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

/**
 * POST /api/memory/observe — write a memory observation.
 */
export async function handleMemoryObserve(c: Context<{ Bindings: Env }>): Promise<Response> {
	const requestId = c.get("requestId") ?? crypto.randomUUID();

	const body = await c.req.json().catch(() => null);
	const parsed = MemoryObserveSchema.safeParse(body);
	if (!parsed.success) {
		return c.json({ error: "Invalid request body", details: parsed.error.issues }, 400);
	}

	const { title, content, source, file_path } = parsed.data;

	// Audit the write attempt (Invariant #2)
	const logger = new AuditLogger(c.env.DB);
	try {
		await logger.logBestEffort({
			request_id: requestId,
			action: "memory_observe",
			actor: source,
			details: JSON.stringify({ title, contentLength: content.length }),
		});
	} catch {
		// Best-effort audit — don't block writes on audit failure for observations
	}

	try {
		const id = await indexEntry(
			c.env.DB,
			{
				source,
				title,
				content,
				filePath: file_path ?? null,
				sourceModified: new Date().toISOString(),
			},
			(c.env as Record<string, unknown>).AI as AiBinding | undefined,
			(c.env as Record<string, unknown>).VECTORIZE as VectorizeBinding | undefined,
		);

		return c.json({ id, status: "indexed" }, 201);
	} catch (err) {
		if (err instanceof DuplicateEntryError) {
			return c.json({ error: "Duplicate entry", content_hash: err.contentHash }, 409);
		}
		if (err instanceof MemoryQuotaError) {
			return c.json({ error: err.message }, 413);
		}

		const message = err instanceof Error ? err.message : "Unknown error";
		console.error(`[memory-api] observe failed: ${message}`);
		return c.json({ error: "Failed to index memory entry" }, 500);
	}
}

/**
 * GET /api/memory/search — hybrid search across shared memory.
 */
export async function handleMemorySearch(c: Context<{ Bindings: Env }>): Promise<Response> {
	const queryParsed = MemorySearchQuerySchema.safeParse({
		query: c.req.query("query"),
		source: c.req.query("source") || undefined,
		limit: c.req.query("limit") ? Number(c.req.query("limit")) : undefined,
	});

	if (!queryParsed.success) {
		return c.json({ error: "Invalid query parameters", details: queryParsed.error.issues }, 400);
	}

	try {
		const results = await hybridSearch(
			c.env.DB,
			queryParsed.data,
			(c.env as Record<string, unknown>).AI as AiBinding | undefined,
			(c.env as Record<string, unknown>).VECTORIZE as VectorizeBinding | undefined,
		);

		return c.json({ results, total: results.length });
	} catch (err) {
		const message = err instanceof Error ? err.message : "Unknown error";
		console.error(`[memory-api] search failed: ${message}`);
		return c.json({ error: "Search failed" }, 500);
	}
}
