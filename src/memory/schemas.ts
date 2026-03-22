import { z } from "zod";

// ---------------------------------------------------------------------------
// Memory entry schemas
// ---------------------------------------------------------------------------

export const MemorySourceSchema = z.enum(["openclaw", "claude-code"]);
export type MemorySource = z.infer<typeof MemorySourceSchema>;

export const MemoryEntrySchema = z.object({
	id: z.string().optional(),
	source: MemorySourceSchema,
	file_path: z.string().nullable().optional(),
	title: z.string().min(1, "Title is required").max(500),
	content: z.string().min(1, "Content is required"),
	content_hash: z.string().optional(),
	indexed_at: z.string().optional(),
	source_modified: z.string().nullable().optional(),
});

export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;

// ---------------------------------------------------------------------------
// Search schemas
// ---------------------------------------------------------------------------

export const MemorySearchQuerySchema = z.object({
	query: z.string().min(1, "Search query is required").max(1000),
	source: MemorySourceSchema.optional(),
	limit: z.number().int().min(1).max(50).default(10),
});

export type MemorySearchQuery = z.infer<typeof MemorySearchQuerySchema>;

export interface MemorySearchResult {
	readonly id: string;
	readonly source: MemorySource;
	readonly title: string;
	readonly content: string;
	readonly score: number;
	readonly file_path: string | null;
	readonly indexed_at: string;
}

// ---------------------------------------------------------------------------
// Observe (write) schema — used by HTTP API
// ---------------------------------------------------------------------------

export const MemoryObserveSchema = z.object({
	title: z.string().min(1).max(500),
	content: z.string().min(1),
	source: MemorySourceSchema.default("claude-code"),
	file_path: z.string().nullable().optional(),
});

export type MemoryObserve = z.infer<typeof MemoryObserveSchema>;

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

export interface MemoryStats {
	readonly source: MemorySource;
	readonly entry_count: number;
	readonly total_bytes: number;
	readonly updated_at: string;
}
