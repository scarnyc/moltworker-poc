/**
 * Memory Indexer — R2 markdown -> D1 + Vectorize indexing.
 *
 * Reads OpenClaw memory files from R2 (daily logs, MEMORY.md),
 * scrubs credentials and PII, computes SHA-256 content hash for dedup,
 * and inserts into D1 memory_entries table.
 *
 * Security Invariants maintained:
 *   #1 — filterCredentials() strips credential patterns before indexing
 *   #5 — scrubPii() + filterCredentials() before persistence (no creds in memory)
 *   #4 — validateMemoryWrite() enforces per-entry size cap
 */

import { filterCredentials } from "../security/credential-filter";
import { validateMemoryWrite } from "../security/memory-caps";
import { scrubPii } from "../security/pii-filter";
import type { MemoryCategory } from "../types";
import type { AiBinding, VectorizeBinding } from "./embeddings";
import { generateEmbeddings, upsertEmbeddings } from "./embeddings";
import { DuplicateEntryError, MemoryQuotaError } from "./errors";
import type { MemorySource } from "./schemas";

// ---------------------------------------------------------------------------
// Content hash
// ---------------------------------------------------------------------------

export async function computeContentHash(content: string): Promise<string> {
	const data = new TextEncoder().encode(content);
	const hashBuffer = await crypto.subtle.digest("SHA-256", data);
	const hashArray = new Uint8Array(hashBuffer);
	return Array.from(hashArray)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

// ---------------------------------------------------------------------------
// R2 markdown parsing
// ---------------------------------------------------------------------------

export interface ParsedMarkdown {
	readonly title: string;
	readonly content: string;
	readonly filePath: string;
}

/**
 * Parse a markdown file into title + content.
 * Extracts first heading (# or ##) as title, remainder as content.
 */
export function parseMarkdownFile(filePath: string, rawContent: string): ParsedMarkdown {
	const trimmed = rawContent.trim();
	if (trimmed.length === 0) {
		return { title: filePath, content: "", filePath };
	}

	// Extract title from first heading line
	const lines = trimmed.split("\n");
	let title = filePath;
	let contentStart = 0;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]?.trim() ?? "";
		if (line.startsWith("#")) {
			title = line.replace(/^#+\s*/, "").trim();
			contentStart = i + 1;
			break;
		}
	}

	const content = lines.slice(contentStart).join("\n").trim();
	return { title: title || filePath, content: content || trimmed, filePath };
}

// ---------------------------------------------------------------------------
// R2 listing + reading
// ---------------------------------------------------------------------------

export interface R2MemoryFile {
	readonly key: string;
	readonly lastModified: Date;
}

/**
 * List markdown files from R2 sessions bucket under OpenClaw memory paths.
 */
export async function listR2MemoryFiles(r2: R2Bucket, prefix: string): Promise<R2MemoryFile[]> {
	const files: R2MemoryFile[] = [];
	let cursor: string | undefined;

	do {
		const list = await r2.list({ prefix, cursor, limit: 500 });
		for (const obj of list.objects) {
			if (obj.key.endsWith(".md")) {
				files.push({ key: obj.key, lastModified: obj.uploaded });
			}
		}
		cursor = list.truncated ? list.cursor : undefined;
	} while (cursor);

	return files;
}

/**
 * Read a markdown file from R2.
 */
export async function readR2File(r2: R2Bucket, key: string): Promise<string | null> {
	const obj = await r2.get(key);
	if (!obj) return null;
	return obj.text();
}

// ---------------------------------------------------------------------------
// Scrubbing pipeline
// ---------------------------------------------------------------------------

/**
 * Scrub content through credential filter + PII filter.
 * Order: credentials first (more aggressive), then PII.
 */
export function scrubContent(text: string): string {
	return scrubPii(filterCredentials(text));
}

// ---------------------------------------------------------------------------
// D1 indexing
// ---------------------------------------------------------------------------

export interface IndexResult {
	readonly indexed: number;
	readonly skipped: number;
	readonly errors: number;
}

/**
 * Index a single memory entry into D1.
 * Returns the entry ID on success.
 *
 * Enforces:
 * - Content size cap (Invariant #4)
 * - SHA-256 dedup (skips if content_hash already exists)
 * - Credential + PII scrubbing before persistence (Invariants #1, #5)
 */
export async function indexEntry(
	db: D1Database,
	entry: {
		source: MemorySource;
		title: string;
		content: string;
		filePath: string | null;
		sourceModified: string | null;
		category?: MemoryCategory;
		ttl_days?: number | null;
	},
	ai?: AiBinding | null,
	vectorize?: VectorizeBinding | null,
): Promise<string> {
	// Scrub content before any persistence
	const scrubbedTitle = scrubContent(entry.title).trim();
	const scrubbedContent = scrubContent(entry.content).trim();

	if (scrubbedContent.length === 0) {
		throw new Error("Content is empty after scrubbing");
	}

	// Enforce size cap (Invariant #4)
	const capResult = validateMemoryWrite(scrubbedContent);
	if (!capResult.allowed) {
		throw new MemoryQuotaError(capResult.reason ?? "Entry exceeds size limit");
	}

	// Compute content hash for dedup
	const contentHash = await computeContentHash(scrubbedContent);

	// Check for duplicate
	const existing = await db
		.prepare("SELECT id FROM memory_entries WHERE content_hash = ?")
		.bind(contentHash)
		.first<{ id: string }>();

	if (existing) {
		throw new DuplicateEntryError(
			`Entry with content_hash ${contentHash} already exists`,
			contentHash,
		);
	}

	// Insert entry
	const id = crypto.randomUUID();
	const category = entry.category ?? "project";
	const expiresAt =
		entry.ttl_days != null && entry.ttl_days > 0
			? new Date(Date.now() + entry.ttl_days * 86400000).toISOString()
			: null;
	await db
		.prepare(
			"INSERT INTO memory_entries (id, source, file_path, title, content, content_hash, source_modified, category, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		)
		.bind(
			id,
			entry.source,
			entry.filePath,
			scrubbedTitle,
			scrubbedContent,
			contentHash,
			entry.sourceModified,
			category,
			expiresAt,
		)
		.run();

	// Update stats (best-effort — don't fail the index if stats update fails)
	try {
		const contentBytes = new TextEncoder().encode(scrubbedContent).byteLength;
		await db
			.prepare(
				"UPDATE memory_stats SET entry_count = entry_count + 1, total_bytes = total_bytes + ?, updated_at = datetime('now') WHERE source = ?",
			)
			.bind(contentBytes, entry.source)
			.run();
	} catch (statsErr) {
		console.error(
			`[memory-indexer] Stats update failed (entry still indexed): ${statsErr instanceof Error ? statsErr.message : String(statsErr)}`,
		);
	}

	// Generate and upsert embedding to Vectorize (best-effort — don't fail D1 write)
	if (ai && vectorize) {
		try {
			const textForEmbedding = `${scrubbedTitle}\n${scrubbedContent}`;
			const embeddings = await generateEmbeddings(ai, [textForEmbedding]);
			const embedding = embeddings[0];
			if (embedding) {
				await upsertEmbeddings(vectorize, [
					{ id, embedding, source: entry.source, title: scrubbedTitle },
				]);
			}
		} catch (embeddingErr) {
			console.error(
				`[memory-indexer] Embedding generation failed (non-fatal): ${embeddingErr instanceof Error ? embeddingErr.message : String(embeddingErr)}`,
			);
		}
	}

	return id;
}

/**
 * Index all R2 markdown files from a given prefix into D1.
 * Skips duplicates, respects size caps.
 */
export async function indexR2Files(
	db: D1Database,
	r2: R2Bucket,
	prefix: string,
	source: MemorySource,
	ai?: AiBinding | null,
	vectorize?: VectorizeBinding | null,
): Promise<IndexResult> {
	const files = await listR2MemoryFiles(r2, prefix);
	let indexed = 0;
	let skipped = 0;
	let errors = 0;

	for (const file of files) {
		try {
			const raw = await readR2File(r2, file.key);
			if (!raw || raw.trim().length === 0) {
				skipped++;
				continue;
			}

			const parsed = parseMarkdownFile(file.key, raw);
			if (parsed.content.length === 0) {
				skipped++;
				continue;
			}

			await indexEntry(
				db,
				{
					source,
					title: parsed.title,
					content: parsed.content,
					filePath: file.key,
					sourceModified: file.lastModified.toISOString(),
				},
				ai,
				vectorize,
			);
			indexed++;
		} catch (err) {
			if (err instanceof DuplicateEntryError) {
				skipped++;
			} else {
				errors++;
				console.error(
					`[memory-indexer] Error indexing ${file.key}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	return { indexed, skipped, errors };
}
