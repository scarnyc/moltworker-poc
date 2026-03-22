/**
 * Memory module — barrel exports.
 *
 * Shared long-term memory index for cross-agent search.
 * OpenClaw R2 markdown files + Claude Code observations
 * indexed into D1 (FTS5) + Vectorize for hybrid search.
 */

export { DuplicateEntryError, MemoryQuotaError } from "./errors";
export {
	computeContentHash,
	indexEntry,
	indexR2Files,
	listR2MemoryFiles,
	parseMarkdownFile,
	readR2File,
	scrubContent,
} from "./indexer";
export type { IndexResult, ParsedMarkdown, R2MemoryFile } from "./indexer";
export {
	EMBEDDING_DIMENSIONS,
	EMBEDDING_MODEL,
	generateEmbeddings,
	generateQueryEmbedding,
	queryVectorize,
	upsertEmbeddings,
} from "./embeddings";
export type {
	AiBinding,
	VectorizeBinding,
	VectorizeMatch,
	VectorizeVector,
} from "./embeddings";
export {
	escapeFtsQuery,
	hybridSearch,
	reciprocalRankFusion,
	searchFts,
} from "./search";
export {
	MemoryEntrySchema,
	MemoryObserveSchema,
	MemorySearchQuerySchema,
	MemorySourceSchema,
} from "./schemas";
export type {
	MemoryEntry,
	MemoryObserve,
	MemorySearchQuery,
	MemorySearchResult,
	MemorySource,
	MemoryStats,
} from "./schemas";
