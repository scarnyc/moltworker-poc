import { z } from "zod";
import { GranolaMcpClient } from "../services/granola-mcp-client";
import { refreshGranolaToken } from "../services/granola-oauth";
import type { Env } from "../types";

const GRANOLA_CONTENT_LIMIT = 2000;
const MAX_RECURSION_DEPTH = 20;

/** Recursively truncate long string fields in Granola API responses to reduce token usage. */
export function truncateGranolaContent(data: unknown, depth = 0): unknown {
	if (depth > MAX_RECURSION_DEPTH) return data;
	if (data === null || data === undefined) return data;
	if (typeof data === "string") {
		return data.length > GRANOLA_CONTENT_LIMIT
			? `${data.slice(0, GRANOLA_CONTENT_LIMIT)} [truncated]`
			: data;
	}
	if (typeof data === "number" || typeof data === "boolean") return data;
	if (Array.isArray(data)) return data.map((item) => truncateGranolaContent(item, depth + 1));
	if (typeof data === "object") {
		const obj = data as Record<string, unknown>;
		const result: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(obj)) {
			if (typeof value === "string" && value.length > GRANOLA_CONTENT_LIMIT) {
				result[key] = `${value.slice(0, GRANOLA_CONTENT_LIMIT)} [truncated]`;
			} else if (typeof value === "object" && value !== null) {
				result[key] = truncateGranolaContent(value, depth + 1);
			} else {
				result[key] = value;
			}
		}
		return result;
	}
	return data;
}

export const ListGranolaMeetingsSchema = z.object({
	time_range: z
		.enum(["this_week", "last_week", "last_30_days", "custom"])
		.default("last_30_days")
		.optional(),
	custom_start: z.string().datetime({ offset: true }).optional(),
	custom_end: z.string().datetime({ offset: true }).optional(),
});

export const GetGranolaMeetingSchema = z.object({
	id: z.string().min(1, "Meeting ID is required"),
	include_transcript: z.boolean().default(false).optional(),
});

export const QueryGranolaMeetingsSchema = z.object({
	query: z.string().min(2, "Query must be at least 2 characters"),
});

type GranolaEnv = Pick<
	Env,
	"GRANOLA_OAUTH_TOKEN" | "GRANOLA_REFRESH_TOKEN" | "GRANOLA_CLIENT_ID" | "KV"
>;

export interface GranolaDeps {
	createClient: (env: GranolaEnv) => GranolaMcpClient;
}

const KV_ACCESS_TOKEN_KEY = "granola:access_token";
const KV_REFRESH_TOKEN_KEY = "granola:refresh_token";

const defaultDeps: GranolaDeps = {
	createClient: (env: GranolaEnv) => {
		let cachedToken: string | null = null;

		const getToken = async () => {
			if (cachedToken) return cachedToken;
			const kvToken = await env.KV.get(KV_ACCESS_TOKEN_KEY).catch(() => null);
			if (kvToken) {
				cachedToken = kvToken;
				return kvToken;
			}
			return env.GRANOLA_OAUTH_TOKEN;
		};

		const canRefresh = env.GRANOLA_REFRESH_TOKEN && env.GRANOLA_CLIENT_ID;
		const onTokenRefresh = canRefresh
			? async () => {
					// Invalidate stale cached token so getToken() fetches fresh on retry
					cachedToken = null;
					// Use rotated refresh token from KV if available, otherwise use secret
					const kvRefresh = await env.KV.get(KV_REFRESH_TOKEN_KEY).catch(() => null);
					const result = await refreshGranolaToken({
						clientId: env.GRANOLA_CLIENT_ID,
						refreshToken: kvRefresh ?? env.GRANOLA_REFRESH_TOKEN,
					});
					const ttl = Math.max(result.expiresIn - 60, 60);
					await env.KV.put(KV_ACCESS_TOKEN_KEY, result.accessToken, { expirationTtl: ttl }).catch(
						(err) => console.error("granola: KV put access_token failed:", err),
					);
					// Store rotated refresh token if the server issued a new one
					if (result.newRefreshToken) {
						await env.KV.put(KV_REFRESH_TOKEN_KEY, result.newRefreshToken).catch((err) =>
							console.error("granola: KV put refresh_token failed:", err),
						);
					}
					cachedToken = result.accessToken;
					return result.accessToken;
				}
			: undefined;

		return new GranolaMcpClient(getToken, onTokenRefresh);
	},
};

export async function listGranolaMeetings(
	args: z.infer<typeof ListGranolaMeetingsSchema>,
	env: GranolaEnv,
	deps: GranolaDeps = defaultDeps,
): Promise<{ content: string }> {
	const input = ListGranolaMeetingsSchema.parse(args);
	const client = deps.createClient(env);
	const mcpArgs: Record<string, unknown> = {};

	if (input.time_range === "custom") {
		mcpArgs.time_range = "custom";
		if (input.custom_start) mcpArgs.custom_start = input.custom_start;
		if (input.custom_end) mcpArgs.custom_end = input.custom_end;
	} else {
		mcpArgs.time_range = input.time_range ?? "last_30_days";
	}

	const result = await client.callTool("list_meetings", mcpArgs);
	return { content: JSON.stringify(truncateGranolaContent(result)) };
}

export async function getGranolaMeeting(
	args: z.infer<typeof GetGranolaMeetingSchema>,
	env: GranolaEnv,
	deps: GranolaDeps = defaultDeps,
): Promise<{ content: string }> {
	const input = GetGranolaMeetingSchema.parse(args);
	const client = deps.createClient(env);

	if (input.include_transcript) {
		const result = await client.callTool("get_meeting_transcript", {
			meeting_id: input.id,
		});
		return { content: JSON.stringify(truncateGranolaContent(result)) };
	}

	const result = await client.callTool("get_meetings", {
		meeting_ids: [input.id],
	});
	return { content: JSON.stringify(truncateGranolaContent(result)) };
}

export async function queryGranolaMeetings(
	args: z.infer<typeof QueryGranolaMeetingsSchema>,
	env: GranolaEnv,
	deps: GranolaDeps = defaultDeps,
): Promise<{ content: string }> {
	const input = QueryGranolaMeetingsSchema.parse(args);
	const client = deps.createClient(env);
	const result = await client.callTool("query_granola_meetings", {
		query: input.query,
	});
	return { content: JSON.stringify(truncateGranolaContent(result)) };
}

export const listGranolaMeetingsTool = {
	name: "list_granola_meetings",
	description:
		"List Granola meeting notes with time range filtering (this_week, last_week, last_30_days, or custom date range)",
	inputSchema: ListGranolaMeetingsSchema,
	requiresHitl: false as const,
	credentialKey: "GRANOLA_OAUTH_TOKEN",
	handler: listGranolaMeetings,
};

export const getGranolaMeetingTool = {
	name: "get_granola_meeting",
	description:
		"Get a single Granola meeting with notes and attendees. Set include_transcript=true for raw transcript.",
	inputSchema: GetGranolaMeetingSchema,
	requiresHitl: false as const,
	credentialKey: "GRANOLA_OAUTH_TOKEN",
	handler: getGranolaMeeting,
};

export const queryGranolaMeetingsTool = {
	name: "query_granola_meetings",
	description:
		"Search Granola meeting notes with a natural language query. Returns relevant meetings with AI-powered search.",
	inputSchema: QueryGranolaMeetingsSchema,
	requiresHitl: false as const,
	credentialKey: "GRANOLA_OAUTH_TOKEN",
	handler: queryGranolaMeetings,
};
