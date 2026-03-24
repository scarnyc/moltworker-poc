/**
 * Google Write Tools — Worker-side write Google API access.
 *
 * These tools run in the Worker (not the container). All write operations
 * require HITL approval. Uses full-scope OAuth (not read-only).
 *
 * Tools: send_email, create_calendar_event, google_keep_create, google_keep_delete
 */

import { z } from "zod";
import { validateEgressUrl } from "../security/network-policy";
import { refreshFullScopeToken } from "../services/google-oauth";
import type { Env } from "../types";

export const SendEmailSchema = z.object({
	to: z.string().email("Invalid email address"),
	subject: z.string().min(1, "Subject is required"),
	body: z.string().min(1, "Body is required"),
});

export const CreateCalendarEventSchema = z.object({
	calendarId: z
		.string()
		.min(1)
		.refine((v) => v === "primary" || v.includes("@"), "Must be 'primary' or a calendar email/ID")
		.default("primary"),
	summary: z.string().min(1, "Summary is required"),
	startTime: z.string().datetime({ message: "Start time must be ISO 8601" }),
	endTime: z.string().datetime({ message: "End time must be ISO 8601" }),
	description: z.string().optional(),
	attendees: z.array(z.string().email()).optional(),
});

type GoogleWriteEnv = Pick<
	Env,
	"GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "GOOGLE_FULL_SCOPE_REFRESH_TOKEN"
>;

async function getWriteToken(env: GoogleWriteEnv): Promise<string> {
	const result = await refreshFullScopeToken({
		clientId: env.GOOGLE_CLIENT_ID,
		clientSecret: env.GOOGLE_CLIENT_SECRET,
		refreshToken: env.GOOGLE_FULL_SCOPE_REFRESH_TOKEN,
	});
	return result.accessToken;
}

async function sendEmailHandler(
	args: z.infer<typeof SendEmailSchema>,
	env: GoogleWriteEnv,
): Promise<{ content: string }> {
	const input = SendEmailSchema.parse(args);
	const token = await getWriteToken(env);

	// Build RFC 2822 message and base64url encode
	const rawMessage = [
		`To: ${input.to}`,
		`Subject: ${input.subject}`,
		"Content-Type: text/plain; charset=utf-8",
		"",
		input.body,
	].join("\r\n");

	const encoded = btoa(unescape(encodeURIComponent(rawMessage)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

	const sendUrl = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
	// Invariant #8: SSRF guard even for hardcoded Google API URLs (defense-in-depth)
	validateEgressUrl(sendUrl);

	const res = await fetch(sendUrl, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ raw: encoded }),
	});

	if (!res.ok) {
		throw new Error(`Gmail send failed: ${res.status} ${res.statusText}`);
	}
	const data = await res.json();
	return { content: JSON.stringify(data) };
}

async function createCalendarEventHandler(
	args: z.infer<typeof CreateCalendarEventSchema>,
	env: GoogleWriteEnv,
): Promise<{ content: string }> {
	const input = CreateCalendarEventSchema.parse(args);
	const token = await getWriteToken(env);

	const calId = encodeURIComponent(input.calendarId);
	const calUrl = `https://www.googleapis.com/calendar/v3/calendars/${calId}/events`;
	validateEgressUrl(calUrl);

	const res = await fetch(calUrl, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			summary: input.summary,
			description: input.description,
			start: { dateTime: input.startTime },
			end: { dateTime: input.endTime },
			attendees: input.attendees?.map((email) => ({ email })),
		}),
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
		throw new Error(
			`Calendar create failed for "${input.calendarId}": ${res.status} ${res.statusText}${detail}`,
		);
	}
	const data = await res.json();
	return { content: JSON.stringify(data) };
}

export const sendEmail = {
	requiresHitl: true as const,
	handler: sendEmailHandler,
};

export const createCalendarEvent = {
	requiresHitl: true as const,
	handler: createCalendarEventHandler,
};

export const sendEmailTool = {
	name: "send_email",
	description: "Send an email via Gmail (requires approval)",
	inputSchema: SendEmailSchema,
	requiresHitl: true as const,
	credentialKey: "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
	handler: sendEmailHandler,
};

export const createCalendarEventTool = {
	name: "create_calendar_event",
	description:
		"Create a Google Calendar event (requires approval). Use calendarId to target a shared calendar by email.",
	inputSchema: CreateCalendarEventSchema,
	requiresHitl: true as const,
	credentialKey: "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
	handler: createCalendarEventHandler,
};

// ---------------------------------------------------------------------------
// Google Keep — create + delete
// ---------------------------------------------------------------------------

export const CreateKeepNoteSchema = z.object({
	title: z.string().min(1).max(1000),
	body: z.string().max(20000),
});

export const DeleteKeepNoteSchema = z.object({
	noteId: z
		.string()
		.min(1)
		.regex(/^[a-zA-Z0-9_-]+$/, "noteId must be alphanumeric"),
});

async function createKeepNoteHandler(
	args: z.infer<typeof CreateKeepNoteSchema>,
	env: GoogleWriteEnv,
): Promise<{ content: string }> {
	const input = CreateKeepNoteSchema.parse(args);
	const token = await getWriteToken(env);

	const createUrl = "https://keep.googleapis.com/v1/notes";
	validateEgressUrl(createUrl);

	const res = await fetch(createUrl, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			title: input.title,
			body: { text: { text: input.body } },
		}),
	});

	if (!res.ok) {
		throw new Error(`Keep create failed: ${res.status} ${res.statusText}`);
	}
	const data = (await res.json()) as { name: string; title: string; createTime?: string };
	return {
		content: JSON.stringify({
			noteId: data.name.replace("notes/", ""),
			title: data.title,
			createTime: data.createTime,
		}),
	};
}

async function deleteKeepNoteHandler(
	args: z.infer<typeof DeleteKeepNoteSchema>,
	env: GoogleWriteEnv,
): Promise<{ content: string }> {
	const input = DeleteKeepNoteSchema.parse(args);
	const token = await getWriteToken(env);

	const deleteUrl = `https://keep.googleapis.com/v1/notes/${input.noteId}`;
	validateEgressUrl(deleteUrl);

	const res = await fetch(deleteUrl, {
		method: "DELETE",
		headers: {
			Authorization: `Bearer ${token}`,
		},
	});

	if (!res.ok) {
		throw new Error(`Keep delete failed: ${res.status} ${res.statusText}`);
	}
	return { content: JSON.stringify({ deleted: true, noteId: input.noteId }) };
}

export const createKeepNote = {
	requiresHitl: true as const,
	handler: createKeepNoteHandler,
};

export const deleteKeepNote = {
	requiresHitl: true as const,
	handler: deleteKeepNoteHandler,
};

export const createKeepNoteTool = {
	name: "google_keep_create",
	description: "Create a Google Keep note (requires approval)",
	inputSchema: CreateKeepNoteSchema,
	requiresHitl: true as const,
	credentialKey: "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
	handler: createKeepNoteHandler,
};

export const deleteKeepNoteTool = {
	name: "google_keep_delete",
	description: "Delete a Google Keep note (blocked by default — destructive)",
	inputSchema: DeleteKeepNoteSchema,
	requiresHitl: true as const,
	credentialKey: "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
	handler: deleteKeepNoteHandler,
};
