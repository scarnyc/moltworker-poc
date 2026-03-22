import { describe, expect, it, vi } from "vitest";
import {
	EMBEDDING_DIMENSIONS,
	EMBEDDING_MODEL,
	generateEmbeddings,
	generateQueryEmbedding,
	queryVectorize,
	upsertEmbeddings,
} from "../../src/memory/embeddings";
import type { AiBinding, VectorizeBinding } from "../../src/memory/embeddings";

// ---------------------------------------------------------------------------
// Mock AI binding
// ---------------------------------------------------------------------------
function mockAi(embeddings?: number[][]): AiBinding {
	return {
		run: vi.fn().mockResolvedValue({
			data: embeddings ?? [new Array(EMBEDDING_DIMENSIONS).fill(0.1)],
		}),
	};
}

// ---------------------------------------------------------------------------
// Mock Vectorize binding
// ---------------------------------------------------------------------------
function mockVectorize(matches?: Array<{ id: string; score: number }>): VectorizeBinding {
	return {
		upsert: vi.fn().mockResolvedValue({ count: 1 }),
		query: vi.fn().mockResolvedValue({
			matches: matches ?? [{ id: "entry-1", score: 0.95, metadata: { source: "openclaw" } }],
		}),
	};
}

describe("Memory Embeddings", () => {
	describe("constants", () => {
		it("uses bge-small-en-v1.5 model", () => {
			expect(EMBEDDING_MODEL).toBe("@cf/baai/bge-small-en-v1.5");
		});

		it("produces 384-dimensional embeddings", () => {
			expect(EMBEDDING_DIMENSIONS).toBe(384);
		});
	});

	describe("generateEmbeddings", () => {
		it("calls AI binding with correct model", async () => {
			const ai = mockAi();
			await generateEmbeddings(ai, ["test text"]);
			expect(ai.run).toHaveBeenCalledWith(EMBEDDING_MODEL, { text: ["test text"] });
		});

		it("returns empty array for empty input", async () => {
			const ai = mockAi();
			const result = await generateEmbeddings(ai, []);
			expect(result).toEqual([]);
			expect(ai.run).not.toHaveBeenCalled();
		});

		it("truncates very long texts to 8000 chars", async () => {
			const ai = mockAi();
			const longText = "a".repeat(10000);
			await generateEmbeddings(ai, [longText]);
			const callArgs = (ai.run as ReturnType<typeof vi.fn>).mock.calls[0];
			const texts = (callArgs?.[1] as { text: string[] }).text;
			expect(texts[0]).toHaveLength(8000);
		});

		it("handles multiple texts", async () => {
			const embeddings = [
				new Array(EMBEDDING_DIMENSIONS).fill(0.1),
				new Array(EMBEDDING_DIMENSIONS).fill(0.2),
			];
			const ai = mockAi(embeddings);
			const result = await generateEmbeddings(ai, ["text1", "text2"]);
			expect(result).toHaveLength(2);
		});
	});

	describe("generateQueryEmbedding", () => {
		it("returns a single embedding vector", async () => {
			const embedding = new Array(EMBEDDING_DIMENSIONS).fill(0.5);
			const ai = mockAi([embedding]);
			const result = await generateQueryEmbedding(ai, "search query");
			expect(result).toHaveLength(EMBEDDING_DIMENSIONS);
		});

		it("throws if AI returns empty data", async () => {
			const ai = mockAi([]);
			await expect(generateQueryEmbedding(ai, "query")).rejects.toThrow(
				"Failed to generate query embedding",
			);
		});
	});

	describe("upsertEmbeddings", () => {
		it("upserts vectors into Vectorize", async () => {
			const vectorize = mockVectorize();
			const count = await upsertEmbeddings(vectorize, [
				{
					id: "entry-1",
					embedding: new Array(EMBEDDING_DIMENSIONS).fill(0.1),
					source: "openclaw",
					title: "Test",
				},
			]);
			expect(count).toBe(1);
			expect(vectorize.upsert).toHaveBeenCalledWith(
				expect.arrayContaining([
					expect.objectContaining({
						id: "entry-1",
						metadata: { source: "openclaw", title: "Test" },
					}),
				]),
			);
		});

		it("returns 0 for empty entries", async () => {
			const vectorize = mockVectorize();
			const count = await upsertEmbeddings(vectorize, []);
			expect(count).toBe(0);
			expect(vectorize.upsert).not.toHaveBeenCalled();
		});
	});

	describe("queryVectorize", () => {
		it("queries with topK and returns matches", async () => {
			const vectorize = mockVectorize([
				{ id: "a", score: 0.9 },
				{ id: "b", score: 0.8 },
			]);
			const results = await queryVectorize(vectorize, new Array(EMBEDDING_DIMENSIONS).fill(0.1), {
				topK: 5,
			});
			expect(results).toHaveLength(2);
		});

		it("passes source filter when provided", async () => {
			const vectorize = mockVectorize();
			await queryVectorize(vectorize, new Array(EMBEDDING_DIMENSIONS).fill(0.1), {
				topK: 5,
				source: "openclaw",
			});
			expect(vectorize.query).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					filter: { source: "openclaw" },
				}),
			);
		});

		it("omits filter when no source specified", async () => {
			const vectorize = mockVectorize();
			await queryVectorize(vectorize, new Array(EMBEDDING_DIMENSIONS).fill(0.1), {
				topK: 5,
			});
			expect(vectorize.query).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					filter: undefined,
				}),
			);
		});
	});
});
