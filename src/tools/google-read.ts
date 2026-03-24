/**
 * Google Read Tools — Worker-side read-only Google API access.
 *
 * These tools run in the Worker (not the container). The Worker holds
 * the Google OAuth credentials and calls the APIs directly, so the
 * container never sees credentials.
 *
 * Tools: google_gmail_list, google_calendar_events, google_calendar_list,
 *        google_drive_list, google_keep_list, google_keep_get
 */

import { z } from "zod";
import { validateEgressUrl } from "../security/network-policy";
import { refreshReadOnlyToken } from "../services/google-oauth";
import type { Env } from "../types";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type GoogleReadEnv = Pick<
	Env,
	"GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "GOOGLE_REFRESH_TOKEN_READONLY"
>;

/**
 * Module-level OAuth token cache. Google access tokens last 1 hour; we cache
 * within a single Worker isolate to avoid redundant refreshes when the agent
 * loop calls multiple Google tools in sequence.
 *
 * LIMITATION (single-tenant assumption): In the current deployment, one
 * user/session is active at a time. If this becomes multi-tenant, move
 * token caching to per-session state (e.g., KV keyed by session ID)
 * to prevent cross-session token leakage.
 */
let cachedToken: { value: string; expiresAt: number } | null = null;

async function getReadToken(env: GoogleReadEnv): Promise<string> {
	if (cachedToken && Date.now() < cachedToken.expiresAt) {
		return cachedToken.value;
	}
	const result = await refreshReadOnlyToken({
		clientId: env.GOOGLE_CLIENT_ID,
		clientSecret: env.GOOGLE_CLIENT_SECRET,
		refreshToken: env.GOOGLE_REFRESH_TOKEN_READONLY,
	});
	// Cache with 5-minute safety margin
	cachedToken = {
		value: result.accessToken,
		expiresAt: Date.now() + (result.expiresIn - 300) * 1000,
	};
	return result.accessToken;
}

/** Reset token cache — exposed for testing */
export function resetTokenCache(): void {
	cachedToken = null;
}

async function googleGet(url: string, token: string): Promise<unknown> {
	// Invariant #8: SSRF guard even for hardcoded Google API URLs (defense-in-depth)
	validateEgressUrl(url);

	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${token}` },
	});
	if (!res.ok) {
		let detail = "";
		try {
			const body = (await res.json()) as { error?: { message?: string } };
			if (body.error?.message) {
				detail = ` — ${body.error.message}`;
			}
		} catch {
			// Response body not JSON; proceed with status-only message
		}
		throw new Error(`Google API error: ${res.status} ${res.statusText}${detail}`);
	}
	return res.json();
}

// ---------------------------------------------------------------------------
// gmail_list — list recent/unread Gmail messages
// ---------------------------------------------------------------------------

export const GmailListSchema = z.object({
	query: z.string().default("is:unread newer_than:1d"),
	maxResults: z.number().min(1).max(50).default(20),
});

async function gmailListHandler(
	args: z.infer<typeof GmailListSchema>,
	env: GoogleReadEnv,
): Promise<{ content: string }> {
	const input = GmailListSchema.parse(args);
	const token = await getReadToken(env);

	const params = new URLSearchParams({
		q: input.query,
		maxResults: String(input.maxResults),
	});
	const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`;
	const listData = (await googleGet(listUrl, token)) as {
		messages?: Array<{ id: string; threadId: string }>;
		resultSizeEstimate?: number;
	};

	if (!listData.messages || listData.messages.length === 0) {
		return {
			content: JSON.stringify({ messages: [], totalEstimate: listData.resultSizeEstimate ?? 0 }),
		};
	}

	// Fetch metadata for each message (subject, from, date)
	const summaries = await Promise.all(
		listData.messages.slice(0, input.maxResults).map(async (msg) => {
			const detailUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`;
			const detail = (await googleGet(detailUrl, token)) as {
				id: string;
				snippet: string;
				payload?: { headers?: Array<{ name: string; value: string }> };
			};
			const headers = detail.payload?.headers ?? [];
			return {
				id: detail.id,
				subject: headers.find((h) => h.name === "Subject")?.value ?? "(no subject)",
				from: headers.find((h) => h.name === "From")?.value ?? "",
				date: headers.find((h) => h.name === "Date")?.value ?? "",
				snippet: detail.snippet,
			};
		}),
	);

	return {
		content: JSON.stringify({
			messages: summaries,
			totalEstimate: listData.resultSizeEstimate ?? summaries.length,
		}),
	};
}

export const gmailListTool = {
	name: "google_gmail_list",
	description: "List recent Gmail messages with metadata (read-only)",
	inputSchema: GmailListSchema,
	requiresHitl: false as const,
	credentialKey: "GOOGLE_REFRESH_TOKEN_READONLY",
	handler: gmailListHandler,
};

// ---------------------------------------------------------------------------
// calendar_events — list today's calendar events
// ---------------------------------------------------------------------------

export const CalendarEventsSchema = z.object({
	calendarId: z
		.string()
		.min(1)
		.max(256)
		.refine(
			(v) => v === "primary" || (v.includes("@") && !/[\x00-\x1f]/.test(v)),
			"Must be 'primary' or a calendar email/ID",
		)
		.default("primary"),
	timeMin: z.string().datetime({ offset: true }).optional(),
	timeMax: z.string().datetime({ offset: true }).optional(),
	maxResults: z.number().min(1).max(50).default(20),
});

async function calendarEventsHandler(
	args: z.infer<typeof CalendarEventsSchema>,
	env: GoogleReadEnv,
): Promise<{ content: string }> {
	const input = CalendarEventsSchema.parse(args);
	const token = await getReadToken(env);

	// Default to today if no time range specified
	const now = new Date();
	const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
	const tomorrowStart = new Date(
		now.getFullYear(),
		now.getMonth(),
		now.getDate() + 1,
	).toISOString();

	const params = new URLSearchParams({
		timeMin: input.timeMin ?? todayStart,
		timeMax: input.timeMax ?? tomorrowStart,
		singleEvents: "true",
		orderBy: "startTime",
		maxResults: String(input.maxResults),
	});

	const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(input.calendarId)}/events?${params}`;
	const data = (await googleGet(url, token)) as {
		items?: Array<{
			summary: string;
			start: { dateTime?: string; date?: string };
			end: { dateTime?: string; date?: string };
			location?: string;
			description?: string;
		}>;
	};

	const events = (data.items ?? []).map((e) => ({
		summary: e.summary,
		start: e.start.dateTime ?? e.start.date ?? "",
		end: e.end.dateTime ?? e.end.date ?? "",
		location: e.location,
	}));

	return { content: JSON.stringify({ events }) };
}

export const calendarEventsTool = {
	name: "google_calendar_events",
	description:
		"List calendar events for a time range (defaults to today, read-only). Pass calendarId to read shared calendars.",
	inputSchema: CalendarEventsSchema,
	requiresHitl: false as const,
	credentialKey: "GOOGLE_REFRESH_TOKEN_READONLY",
	handler: calendarEventsHandler,
};

// ---------------------------------------------------------------------------
// calendar_list — list all calendars (including shared)
// ---------------------------------------------------------------------------

export const CalendarListSchema = z.object({
	maxResults: z.number().min(1).max(250).default(100),
});

async function calendarListHandler(
	args: z.infer<typeof CalendarListSchema>,
	env: GoogleReadEnv,
): Promise<{ content: string }> {
	const input = CalendarListSchema.parse(args);
	const token = await getReadToken(env);

	const params = new URLSearchParams({
		maxResults: String(input.maxResults),
	});

	const url = `https://www.googleapis.com/calendar/v3/users/me/calendarList?${params}`;
	const data = (await googleGet(url, token)) as {
		items?: Array<{
			id: string;
			summary: string;
			accessRole: string;
			primary?: boolean;
			timeZone?: string;
		}>;
	};

	const calendars = (data.items ?? []).map((c) => ({
		id: c.id,
		summary: c.summary,
		accessRole: c.accessRole,
		primary: c.primary ?? false,
		timeZone: c.timeZone,
	}));

	return { content: JSON.stringify({ calendars }) };
}

export const calendarListTool = {
	name: "google_calendar_list",
	description: "List all calendars (including shared) the user has access to (read-only)",
	inputSchema: CalendarListSchema,
	requiresHitl: false as const,
	credentialKey: "GOOGLE_REFRESH_TOKEN_READONLY",
	handler: calendarListHandler,
};

// ---------------------------------------------------------------------------
// drive_list — list recent Drive files
// ---------------------------------------------------------------------------

export const DriveListSchema = z.object({
	query: z.string().default("trashed = false"),
	maxResults: z.number().min(1).max(50).default(20),
});

async function driveListHandler(
	args: z.infer<typeof DriveListSchema>,
	env: GoogleReadEnv,
): Promise<{ content: string }> {
	const input = DriveListSchema.parse(args);
	const token = await getReadToken(env);

	const params = new URLSearchParams({
		q: input.query,
		pageSize: String(input.maxResults),
		fields: "files(id,name,mimeType,modifiedTime,webViewLink)",
		orderBy: "modifiedTime desc",
	});

	const url = `https://www.googleapis.com/drive/v3/files?${params}`;
	const data = (await googleGet(url, token)) as {
		files?: Array<{
			id: string;
			name: string;
			mimeType: string;
			modifiedTime: string;
			webViewLink: string;
		}>;
	};

	return { content: JSON.stringify({ files: data.files ?? [] }) };
}

export const driveListTool = {
	name: "google_drive_list",
	description: "List recent Google Drive files (read-only)",
	inputSchema: DriveListSchema,
	requiresHitl: false as const,
	credentialKey: "GOOGLE_REFRESH_TOKEN_READONLY",
	handler: driveListHandler,
};

// ---------------------------------------------------------------------------
// keep_list — list Google Keep notes
// ---------------------------------------------------------------------------

export const KeepListSchema = z.object({
	filter: z.string().optional(),
	pageSize: z.number().min(1).max(100).default(25),
});

async function keepListHandler(
	args: z.infer<typeof KeepListSchema>,
	env: GoogleReadEnv,
): Promise<{ content: string }> {
	const input = KeepListSchema.parse(args);
	const token = await getReadToken(env);

	const params = new URLSearchParams({
		pageSize: String(input.pageSize),
	});
	if (input.filter) {
		params.set("filter", input.filter);
	}

	const url = `https://keep.googleapis.com/v1/notes?${params}`;
	const data = (await googleGet(url, token)) as {
		notes?: Array<{
			name: string;
			title: string;
			body?: { text?: { text?: string } };
			createTime?: string;
			updateTime?: string;
		}>;
	};

	const notes = (data.notes ?? []).map((n) => ({
		noteId: n.name.replace("notes/", ""),
		title: n.title,
		snippet: (n.body?.text?.text ?? "").slice(0, 200),
		createTime: n.createTime,
		updateTime: n.updateTime,
	}));

	return { content: JSON.stringify({ notes }) };
}

export const keepListTool = {
	name: "google_keep_list",
	description: "List Google Keep notes with optional filter (read-only)",
	inputSchema: KeepListSchema,
	requiresHitl: false as const,
	credentialKey: "GOOGLE_REFRESH_TOKEN_READONLY",
	handler: keepListHandler,
};

// ---------------------------------------------------------------------------
// keep_get — get a single Google Keep note by ID
// ---------------------------------------------------------------------------

export const KeepGetSchema = z.object({
	noteId: z
		.string()
		.min(1)
		.regex(/^[a-zA-Z0-9_-]+$/, "noteId must be alphanumeric"),
});

async function keepGetHandler(
	args: z.infer<typeof KeepGetSchema>,
	env: GoogleReadEnv,
): Promise<{ content: string }> {
	const input = KeepGetSchema.parse(args);
	const token = await getReadToken(env);

	const url = `https://keep.googleapis.com/v1/notes/${input.noteId}`;
	const data = (await googleGet(url, token)) as {
		name: string;
		title: string;
		body?: { text?: { text?: string } };
		createTime?: string;
		updateTime?: string;
		trashed?: boolean;
	};

	return {
		content: JSON.stringify({
			noteId: data.name.replace("notes/", ""),
			title: data.title,
			body: data.body?.text?.text ?? "",
			createTime: data.createTime,
			updateTime: data.updateTime,
			trashed: data.trashed ?? false,
		}),
	};
}

export const keepGetTool = {
	name: "google_keep_get",
	description: "Get a single Google Keep note by ID (read-only)",
	inputSchema: KeepGetSchema,
	requiresHitl: false as const,
	credentialKey: "GOOGLE_REFRESH_TOKEN_READONLY",
	handler: keepGetHandler,
};
