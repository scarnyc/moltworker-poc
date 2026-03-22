/**
 * Memory Embeddings — Workers AI embedding + Vectorize upsert/query.
 *
 * Uses @cf/baai/bge-small-en-v1.5 (384-dim) for embedding generation
 * and Vectorize for nearest-neighbor search.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Workers AI binding (subset of the Ai interface we need) */
export interface AiBinding {
	run(model: string, input: { text: string | string[] }): Promise<{ data: number[][] }>;
}

/** Vectorize binding (subset of the VectorizeIndex interface we need) */
export interface VectorizeBinding {
	upsert(vectors: VectorizeVector[]): Promise<{ count: number }>;
	query(
		vector: number[],
		options: { topK: number; filter?: Record<string, unknown>; returnMetadata?: boolean },
	): Promise<{ matches: VectorizeMatch[] }>;
}

export interface VectorizeVector {
	id: string;
	values: number[];
	metadata?: Record<string, string>;
}

export interface VectorizeMatch {
	id: string;
	score: number;
	metadata?: Record<string, string> | null;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";
export const EMBEDDING_DIMENSIONS = 384;

// ---------------------------------------------------------------------------
// Embedding generation
// ---------------------------------------------------------------------------

/**
 * Generate embeddings for one or more text inputs.
 * Returns array of 384-dim float vectors.
 */
export async function generateEmbeddings(ai: AiBinding, texts: string[]): Promise<number[][]> {
	if (texts.length === 0) return [];

	// Truncate very long texts to avoid token limits
	const truncated = texts.map((t) => t.slice(0, 8000));

	const result = await ai.run(EMBEDDING_MODEL, { text: truncated });
	return result.data;
}

/**
 * Generate a single embedding for search query.
 */
export async function generateQueryEmbedding(ai: AiBinding, query: string): Promise<number[]> {
	const results = await generateEmbeddings(ai, [query]);
	const embedding = results[0];
	if (!embedding) {
		throw new Error("Failed to generate query embedding");
	}
	return embedding;
}

// ---------------------------------------------------------------------------
// Vectorize operations
// ---------------------------------------------------------------------------

/**
 * Upsert memory entry embeddings into Vectorize.
 */
export async function upsertEmbeddings(
	vectorize: VectorizeBinding,
	entries: Array<{
		id: string;
		embedding: number[];
		source: string;
		title: string;
	}>,
): Promise<number> {
	if (entries.length === 0) return 0;

	const vectors: VectorizeVector[] = entries.map((e) => ({
		id: e.id,
		values: e.embedding,
		metadata: {
			source: e.source,
			title: e.title,
		},
	}));

	const result = await vectorize.upsert(vectors);
	return result.count;
}

/**
 * Query Vectorize for nearest-neighbor matches.
 */
export async function queryVectorize(
	vectorize: VectorizeBinding,
	queryVector: number[],
	options: {
		topK: number;
		source?: string;
	},
): Promise<VectorizeMatch[]> {
	const filter: Record<string, unknown> = {};
	if (options.source) {
		filter.source = options.source;
	}

	const result = await vectorize.query(queryVector, {
		topK: options.topK,
		filter: Object.keys(filter).length > 0 ? filter : undefined,
		returnMetadata: true,
	});

	return result.matches;
}
