import { z } from "zod";
import { validateEgressUrl } from "../security/network-policy";
import type { Env } from "../types";

const GRANOLA_BASE_URL = "https://public-api.granola.ai/v1";
const MAX_QUERY_PAGES = 3;
const PAGE_SIZE = 30;

function toUtcIso(input: string): string {
	return new Date(input).toISOString();
}

export const ListGranolaMeetingsSchema = z.object({
	page_size: z.coerce.number().int().min(1).max(30).default(10).optional(),
	cursor: z.string().optional(),
	created_after: z.string().datetime({ offset: true }).optional(),
	created_before: z.string().datetime({ offset: true }).optional(),
});

export const GetGranolaMeetingSchema = z.object({
	id: z
		.string()
		.min(1, "Note ID is required")
		.regex(/^[a-zA-Z0-9_-]+$/, "Note ID must be alphanumeric"),
	include_transcript: z.boolean().default(true).optional(),
});

export const QueryGranolaMeetingsSchema = z.object({
	query: z.string().min(2, "Query must be at least 2 characters"),
	created_after: z.string().datetime({ offset: true }).optional(),
	created_before: z.string().datetime({ offset: true }).optional(),
	page_size: z.coerce.number().int().min(1).max(30).default(10).optional(),
});

function granolaHeaders(env: Pick<Env, "GRANOLA_API_KEY">): Record<string, string> {
	return {
		Authorization: `Bearer ${env.GRANOLA_API_KEY}`,
		Accept: "application/json",
	};
}

async function handleGranolaError(
	res: Response,
	env: Pick<Env, "GRANOLA_API_KEY">,
): Promise<never> {
	if (res.status === 429) {
		throw new Error("Granola rate limit exceeded — retry after a brief delay");
	}
	let body = "";
	try {
		body = await res.text();
	} catch {
		// Response body unreadable — proceed without it
	}
	// Defense-in-depth: redact known credential from body (MCP handler also filters via filterCredentials)
	if (body && env.GRANOLA_API_KEY) {
		body = body.replaceAll(env.GRANOLA_API_KEY, "[REDACTED]");
	}
	const base = `Granola API error: ${res.status} ${res.statusText}`;
	throw new Error(body ? `${base} — ${body.slice(0, 200)}` : base);
}

async function safeJsonParse(res: Response, context: string): Promise<unknown> {
	const text = await res.text();
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${context}: expected JSON but got: ${text.slice(0, 200)}`);
	}
}

export async function listGranolaMeetings(
	args: z.infer<typeof ListGranolaMeetingsSchema>,
	env: Pick<Env, "GRANOLA_API_KEY">,
): Promise<{ content: string }> {
	const input = ListGranolaMeetingsSchema.parse(args);
	const params = new URLSearchParams();
	params.set("page_size", String(input.page_size ?? 10));
	if (input.cursor) params.set("cursor", input.cursor);
	if (input.created_after) params.set("created_after", toUtcIso(input.created_after));
	if (input.created_before) params.set("created_before", toUtcIso(input.created_before));

	const url = `${GRANOLA_BASE_URL}/notes?${params.toString()}`;
	// Invariant #8: SSRF guard even for hardcoded API URLs (defense-in-depth)
	validateEgressUrl(url);
	const res = await fetch(url, { headers: granolaHeaders(env) });
	if (!res.ok) {
		await handleGranolaError(res, env);
	}
	const data = await safeJsonParse(res, "listGranolaMeetings");
	return { content: JSON.stringify(data) };
}

export async function getGranolaMeeting(
	args: z.infer<typeof GetGranolaMeetingSchema>,
	env: Pick<Env, "GRANOLA_API_KEY">,
): Promise<{ content: string }> {
	const input = GetGranolaMeetingSchema.parse(args);
	const url =
		input.include_transcript !== false
			? `${GRANOLA_BASE_URL}/notes/${input.id}?include=transcript`
			: `${GRANOLA_BASE_URL}/notes/${input.id}`;

	// Invariant #8: SSRF guard even for hardcoded API URLs (defense-in-depth)
	validateEgressUrl(url);
	const res = await fetch(url, { headers: granolaHeaders(env) });
	if (!res.ok) {
		await handleGranolaError(res, env);
	}
	const data = await safeJsonParse(res, "getGranolaMeeting");
	return { content: JSON.stringify(data) };
}

export async function queryGranolaMeetings(
	args: z.infer<typeof QueryGranolaMeetingsSchema>,
	env: Pick<Env, "GRANOLA_API_KEY">,
): Promise<{ content: string }> {
	const input = QueryGranolaMeetingsSchema.parse(args);
	const maxMatches = input.page_size ?? 10;
	const queryLower = input.query.toLowerCase();

	const matches: unknown[] = [];
	let pagesSearched = 0;
	let totalScanned = 0;
	let cursor: string | undefined;

	for (let page = 0; page < MAX_QUERY_PAGES; page++) {
		const params = new URLSearchParams();
		params.set("page_size", String(PAGE_SIZE));
		if (cursor) params.set("cursor", cursor);
		if (input.created_after) params.set("created_after", toUtcIso(input.created_after));
		if (input.created_before) params.set("created_before", toUtcIso(input.created_before));

		const url = `${GRANOLA_BASE_URL}/notes?${params.toString()}`;
		// Invariant #8: SSRF guard even for hardcoded API URLs (defense-in-depth)
		validateEgressUrl(url);
		const res = await fetch(url, { headers: granolaHeaders(env) });
		if (!res.ok) {
			await handleGranolaError(res, env);
		}

		const data = (await safeJsonParse(res, `queryGranolaMeetings page ${page + 1}`)) as {
			notes: Array<{ title?: string }>;
			hasMore: boolean;
			cursor: string | null;
		};
		if (!Array.isArray(data.notes)) {
			const keys =
				typeof data === "object" && data !== null ? Object.keys(data).join(", ") : "none";
			throw new Error(
				`Granola API returned unexpected shape: missing "notes" array (keys: ${keys})`,
			);
		}
		pagesSearched++;

		// Note: list endpoint returns summaries only (no transcripts).
		// Use get_granola_meeting with include_transcript for full text.
		for (const note of data.notes) {
			totalScanned++;
			const title = (note.title ?? "").toLowerCase();
			if (title.includes(queryLower)) {
				matches.push(note);
				if (matches.length >= maxMatches) break;
			}
		}

		if (matches.length >= maxMatches) break;
		if (!data.hasMore || !data.cursor) break;
		cursor = data.cursor;
	}

	return {
		content: JSON.stringify({
			matches,
			pages_searched: pagesSearched,
			total_scanned: totalScanned,
		}),
	};
}

export const listGranolaMeetingsTool = {
	name: "list_granola_meetings",
	description: "List Granola meeting notes with optional date filtering and pagination",
	inputSchema: ListGranolaMeetingsSchema,
	requiresHitl: false as const,
	credentialKey: "GRANOLA_API_KEY",
	handler: listGranolaMeetings,
};

export const getGranolaMeetingTool = {
	name: "get_granola_meeting",
	description: "Get a single Granola meeting note with optional transcript",
	inputSchema: GetGranolaMeetingSchema,
	requiresHitl: false as const,
	credentialKey: "GRANOLA_API_KEY",
	handler: getGranolaMeeting,
};

export const queryGranolaMeetingsTool = {
	name: "query_granola_meetings",
	description:
		"Search Granola meeting notes by keyword in titles. Use get_granola_meeting for full transcript search.",
	inputSchema: QueryGranolaMeetingsSchema,
	requiresHitl: false as const,
	credentialKey: "GRANOLA_API_KEY",
	handler: queryGranolaMeetings,
};
