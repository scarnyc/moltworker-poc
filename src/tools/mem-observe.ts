/**
 * mem_observe MCP tool — cross-agent memory write.
 *
 * Allows OpenClaw to write diary entries / observations to
 * the shared D1+Vectorize memory store. Used for session-end
 * reflection and ongoing learning capture.
 *
 * Security Invariants maintained:
 *   #1 — filterCredentials() strips credential patterns before D1 persistence
 *   #2 — AuditLogger records every observation
 *   #4 — validateMemoryWrite() enforces per-entry size cap
 *   #5 — scrubPii() + filterCredentials() before persistence (no creds in memory)
 */

import { z } from "zod";
import type { AiBinding, VectorizeBinding } from "../memory/embeddings";
import { DuplicateEntryError, MemoryQuotaError } from "../memory/errors";
import { indexEntry } from "../memory/indexer";
import { AuditLogger } from "../services/audit-logger";
import type { Env, MemoryCategory } from "../types";

const MEMORY_CATEGORIES: readonly [MemoryCategory, ...MemoryCategory[]] = [
	"briefing",
	"chat",
	"project",
	"principle",
];

/**
 * Category-based TTL defaults (in days).
 * null = never expires.
 */
export const CATEGORY_TTL_DAYS: Record<string, number | null> = {
	briefing: 30, // daily briefings expire after 1 month
	chat: 14, // conversation memories expire after 2 weeks
	project: 90, // project context lasts a quarter
	principle: null, // principles never expire
};

export const MemObserveSchema = z.object({
	title: z.string().min(1, "Title is required").max(200),
	content: z.string().min(1, "Content is required").max(10000),
	category: z.enum(MEMORY_CATEGORIES),
});

export async function memObserve(
	args: z.infer<typeof MemObserveSchema>,
	env: Pick<Env, "DB"> & { AI?: AiBinding; VECTORIZE?: VectorizeBinding; ADMIN_API_KEY?: string },
): Promise<{ content: string }> {
	const input = MemObserveSchema.parse(args);
	const logger = new AuditLogger(env.DB);
	const requestId = crypto.randomUUID();

	try {
		const ttlDays = CATEGORY_TTL_DAYS[input.category] ?? null;
		const id = await indexEntry(
			env.DB,
			{
				source: "openclaw",
				title: input.title,
				content: input.content,
				filePath: null,
				sourceModified: new Date().toISOString(),
				category: input.category,
				ttl_days: ttlDays,
			},
			(env as Record<string, unknown>).AI as AiBinding | undefined,
			(env as Record<string, unknown>).VECTORIZE as VectorizeBinding | undefined,
		);

		// Strict audit AFTER successful write (Invariant #2) — prevents false positives
		// that would cause fallback diary to be skipped. Uses strict log() (not logBestEffort)
		// so memory writes are always trackable at the tool-specific level.
		await logger.log({
			request_id: requestId,
			action: "mem_observe",
			actor: "openclaw",
			details: JSON.stringify({
				id,
				title: input.title,
				category: input.category,
				status: "observed",
			}),
		});

		return {
			content: JSON.stringify({ id, status: "observed", category: input.category }),
		};
	} catch (err) {
		if (err instanceof DuplicateEntryError) {
			return {
				content: JSON.stringify({
					status: "duplicate",
					message: "This observation has already been recorded.",
				}),
			};
		}
		if (err instanceof MemoryQuotaError) {
			return {
				content: JSON.stringify({
					status: "quota_exceeded",
					message: err.message,
				}),
			};
		}
		throw err;
	}
}

export const memObserveTool = {
	name: "mem_observe",
	description:
		"Record a memory observation to shared long-term memory. Use at the end of every session to capture what you learned — task outcomes, patterns, gotchas, and user preferences.",
	inputSchema: MemObserveSchema,
	requiresHitl: false as const,
	handler: memObserve,
};
