/**
 * Hybrid Memory Search — FTS5 + Vectorize with reciprocal rank fusion.
 *
 * Combines D1 FTS5 full-text search (lexical) with Vectorize nearest-neighbor
 * search (semantic) using reciprocal rank fusion (RRF) to produce a merged
 * ranked result set.
 *
 * Cross-agent: searches both OpenClaw and Claude Code memories by default.
 */

import type { AiBinding, VectorizeBinding, VectorizeMatch } from "./embeddings";
import { generateQueryEmbedding, queryVectorize } from "./embeddings";
import type { MemorySearchQuery, MemorySearchResult, MemorySource } from "./schemas";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** RRF constant k — controls how much rank order matters vs score magnitude */
const RRF_K = 60;

/** Weight for FTS5 results in fusion (lexical match) */
const FTS_WEIGHT = 0.4;

/** Weight for Vectorize results in fusion (semantic match) */
const VECTOR_WEIGHT = 0.6;

// ---------------------------------------------------------------------------
// FTS5 search
// ---------------------------------------------------------------------------

interface FtsRow {
	id: string;
	source: string;
	title: string;
	content: string;
	file_path: string | null;
	indexed_at: string;
	rank: number;
}

/**
 * Search memory entries using D1 FTS5.
 */
export async function searchFts(
	db: D1Database,
	query: string,
	options: { limit: number; source?: MemorySource },
): Promise<FtsRow[]> {
	// Escape FTS5 special characters in the query
	const safeQuery = escapeFtsQuery(query);

	let sql =
		"SELECT me.id, me.source, me.title, me.content, me.file_path, me.indexed_at, rank " +
		"FROM memory_fts " +
		"JOIN memory_entries me ON memory_fts.rowid = me.rowid " +
		"WHERE memory_fts MATCH ? AND me.archived_at IS NULL";
	const params: (string | number)[] = [safeQuery];

	if (options.source) {
		sql += " AND me.source = ?";
		params.push(options.source);
	}

	sql += " ORDER BY rank LIMIT ?";
	params.push(options.limit * 2); // Fetch extra for fusion

	const result = await db
		.prepare(sql)
		.bind(...params)
		.all<FtsRow>();

	return result.results ?? [];
}

/**
 * Escape FTS5 special characters to prevent query syntax errors.
 * Wraps each word in double quotes to force literal matching.
 */
export function escapeFtsQuery(query: string): string {
	// Split on whitespace and wrap each token in quotes
	const tokens = query
		.trim()
		.split(/\s+/)
		.filter((t) => t.length > 0)
		.map((t) => `"${t.replace(/"/g, '""')}"`)
		.join(" ");
	return tokens || '""';
}

// ---------------------------------------------------------------------------
// Reciprocal Rank Fusion
// ---------------------------------------------------------------------------

interface FusionCandidate {
	readonly id: string;
	readonly source: MemorySource;
	readonly title: string;
	readonly content: string;
	readonly filePath: string | null;
	readonly indexedAt: string;
	ftsRank: number | null;
	vectorRank: number | null;
}

/**
 * Merge FTS5 and Vectorize results using reciprocal rank fusion.
 *
 * RRF score = weight_fts / (k + fts_rank) + weight_vec / (k + vec_rank)
 */
export function reciprocalRankFusion(
	ftsResults: FtsRow[],
	vectorResults: Array<{ id: string; score: number }>,
	allEntries: Map<
		string,
		{
			source: MemorySource;
			title: string;
			content: string;
			filePath: string | null;
			indexedAt: string;
		}
	>,
	limit: number,
): MemorySearchResult[] {
	const candidates = new Map<string, FusionCandidate>();

	// Add FTS results with their rank positions
	for (let i = 0; i < ftsResults.length; i++) {
		const row = ftsResults[i];
		if (!row) continue;
		candidates.set(row.id, {
			id: row.id,
			source: row.source as MemorySource,
			title: row.title,
			content: row.content,
			filePath: row.file_path,
			indexedAt: row.indexed_at,
			ftsRank: i + 1,
			vectorRank: null,
		});
	}

	// Add/merge Vectorize results with their rank positions
	for (let i = 0; i < vectorResults.length; i++) {
		const match = vectorResults[i];
		if (!match) continue;

		const existing = candidates.get(match.id);
		if (existing) {
			existing.vectorRank = i + 1;
		} else {
			// Look up entry metadata from the provided map
			const entry = allEntries.get(match.id);
			if (entry) {
				candidates.set(match.id, {
					id: match.id,
					source: entry.source,
					title: entry.title,
					content: entry.content,
					filePath: entry.filePath,
					indexedAt: entry.indexedAt,
					ftsRank: null,
					vectorRank: i + 1,
				});
			}
		}
	}

	// Compute RRF scores
	const scored: Array<MemorySearchResult> = [];
	for (const candidate of candidates.values()) {
		let score = 0;
		if (candidate.ftsRank !== null) {
			score += FTS_WEIGHT / (RRF_K + candidate.ftsRank);
		}
		if (candidate.vectorRank !== null) {
			score += VECTOR_WEIGHT / (RRF_K + candidate.vectorRank);
		}

		scored.push({
			id: candidate.id,
			source: candidate.source,
			title: candidate.title,
			content: candidate.content,
			score,
			file_path: candidate.filePath,
			indexed_at: candidate.indexedAt,
		});
	}

	// Sort by score descending
	scored.sort((a, b) => b.score - a.score);

	return scored.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Hybrid search
// ---------------------------------------------------------------------------

/**
 * Hybrid memory search — FTS5 + Vectorize + RRF.
 *
 * Falls back to FTS-only if Vectorize/AI bindings are not available.
 */
export async function hybridSearch(
	db: D1Database,
	query: MemorySearchQuery,
	ai?: AiBinding | null,
	vectorize?: VectorizeBinding | null,
): Promise<MemorySearchResult[]> {
	// Phase 1: FTS5 search (always available)
	let ftsResults: FtsRow[];
	try {
		ftsResults = await searchFts(db, query.query, {
			limit: query.limit,
			source: query.source,
		});
	} catch (err) {
		console.error(
			`[memory-search] FTS5 search failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		ftsResults = [];
	}

	// Phase 2: Vectorize search (optional — requires AI + Vectorize bindings)
	let vectorResults: VectorizeMatch[] = [];
	if (ai && vectorize) {
		try {
			const queryVector = await generateQueryEmbedding(ai, query.query);
			vectorResults = await queryVectorize(vectorize, queryVector, {
				topK: query.limit * 2,
				source: query.source,
			});
		} catch (err) {
			console.error(
				`[memory-search] Vectorize search failed, falling back to FTS-only: ${err instanceof Error ? err.message : String(err)}`,
			);
			vectorResults = [];
		}
	}

	// If we only have FTS results, return them directly
	if (vectorResults.length === 0) {
		return ftsResults.slice(0, query.limit).map((row, i) => ({
			id: row.id,
			source: row.source as MemorySource,
			title: row.title,
			content: row.content,
			score: 1 / (i + 1), // Simple rank-based score
			file_path: row.file_path,
			indexed_at: row.indexed_at,
		}));
	}

	// Phase 3: Look up metadata for vector-only results (those not in FTS results)
	const ftsIds = new Set(ftsResults.map((r) => r.id));
	const vectorOnlyIds = vectorResults.map((m) => m.id).filter((id) => !ftsIds.has(id));

	const allEntries = new Map<
		string,
		{
			source: MemorySource;
			title: string;
			content: string;
			filePath: string | null;
			indexedAt: string;
		}
	>();

	// Add FTS entries to map
	for (const row of ftsResults) {
		allEntries.set(row.id, {
			source: row.source as MemorySource,
			title: row.title,
			content: row.content,
			filePath: row.file_path,
			indexedAt: row.indexed_at,
		});
	}

	// Fetch vector-only entries from D1
	if (vectorOnlyIds.length > 0) {
		// Batch fetch — D1 doesn't support IN with bind params easily, so loop
		for (const id of vectorOnlyIds) {
			try {
				const row = await db
					.prepare(
						"SELECT id, source, title, content, file_path, indexed_at FROM memory_entries WHERE id = ? AND archived_at IS NULL",
					)
					.bind(id)
					.first<{
						id: string;
						source: string;
						title: string;
						content: string;
						file_path: string | null;
						indexed_at: string;
					}>();
				if (row) {
					allEntries.set(row.id, {
						source: row.source as MemorySource,
						title: row.title,
						content: row.content,
						filePath: row.file_path,
						indexedAt: row.indexed_at,
					});
				}
			} catch (err) {
				console.error(
					`[memory-search] Failed to fetch entry ${id}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	// Phase 4: Reciprocal rank fusion
	return reciprocalRankFusion(ftsResults, vectorResults, allEntries, query.limit);
}
