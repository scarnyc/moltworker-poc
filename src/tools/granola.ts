import { z } from "zod";
import type { Env } from "../types";

const GRANOLA_BASE_URL = "https://api.granola.ai/v0";
const MAX_QUERY_PAGES = 3;
const PAGE_SIZE = 50;

export const ListGranolaMeetingsSchema = z.object({
	limit: z.number().int().min(1).max(50).default(10).optional(),
	cursor: z.string().optional(),
	created_after: z.string().optional(),
	created_before: z.string().optional(),
});

export const GetGranolaMeetingSchema = z.object({
	id: z.string().min(1, "Note ID is required"),
	include_transcript: z.boolean().default(true).optional(),
});

export const QueryGranolaMeetingsSchema = z.object({
	query: z.string().min(2, "Query must be at least 2 characters"),
	created_after: z.string().optional(),
	created_before: z.string().optional(),
	limit: z.number().int().min(1).max(30).default(10).optional(),
});

function granolaHeaders(env: Pick<Env, "GRANOLA_API_KEY">): Record<string, string> {
	return {
		Authorization: `Bearer ${env.GRANOLA_API_KEY}`,
		Accept: "application/json",
	};
}

function handleGranolaError(res: Response): never {
	if (res.status === 429) {
		throw new Error("Granola rate limit exceeded — retry after a brief delay");
	}
	throw new Error(`Granola API error: ${res.status} ${res.statusText}`);
}

export async function listGranolaMeetings(
	args: z.infer<typeof ListGranolaMeetingsSchema>,
	env: Pick<Env, "GRANOLA_API_KEY">,
): Promise<{ content: string }> {
	const input = ListGranolaMeetingsSchema.parse(args);
	const params = new URLSearchParams();
	params.set("limit", String(input.limit ?? 10));
	if (input.cursor) params.set("cursor", input.cursor);
	if (input.created_after) params.set("created_after", input.created_after);
	if (input.created_before) params.set("created_before", input.created_before);

	const url = `${GRANOLA_BASE_URL}/notes?${params.toString()}`;
	const res = await fetch(url, { headers: granolaHeaders(env) });
	if (!res.ok) {
		handleGranolaError(res);
	}
	const data = await res.json();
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

	const res = await fetch(url, { headers: granolaHeaders(env) });
	if (!res.ok) {
		handleGranolaError(res);
	}
	const data = await res.json();
	return { content: JSON.stringify(data) };
}

export async function queryGranolaMeetings(
	args: z.infer<typeof QueryGranolaMeetingsSchema>,
	env: Pick<Env, "GRANOLA_API_KEY">,
): Promise<{ content: string }> {
	const input = QueryGranolaMeetingsSchema.parse(args);
	const maxMatches = input.limit ?? 10;
	const queryLower = input.query.toLowerCase();

	const matches: unknown[] = [];
	let pagesSearched = 0;
	let totalScanned = 0;
	let cursor: string | undefined;

	for (let page = 0; page < MAX_QUERY_PAGES; page++) {
		const params = new URLSearchParams();
		params.set("limit", String(PAGE_SIZE));
		if (cursor) params.set("cursor", cursor);
		if (input.created_after) params.set("created_after", input.created_after);
		if (input.created_before) params.set("created_before", input.created_before);

		const url = `${GRANOLA_BASE_URL}/notes?${params.toString()}`;
		const res = await fetch(url, { headers: granolaHeaders(env) });
		if (!res.ok) {
			handleGranolaError(res);
		}

		const data = (await res.json()) as {
			notes: Array<{ title?: string; transcript?: string }>;
			next_cursor: string | null;
		};
		pagesSearched++;

		for (const note of data.notes) {
			totalScanned++;
			const title = (note.title ?? "").toLowerCase();
			const transcript = (note.transcript ?? "").toLowerCase();
			if (title.includes(queryLower) || transcript.includes(queryLower)) {
				matches.push(note);
				if (matches.length >= maxMatches) break;
			}
		}

		if (matches.length >= maxMatches) break;
		if (!data.next_cursor) break;
		cursor = data.next_cursor;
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
	description: "Search Granola meeting notes by keyword across titles and transcripts",
	inputSchema: QueryGranolaMeetingsSchema,
	requiresHitl: false as const,
	credentialKey: "GRANOLA_API_KEY",
	handler: queryGranolaMeetings,
};
