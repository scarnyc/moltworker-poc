/**
 * Google Write Tools — Worker-side write Google API access.
 *
 * These tools run in the Worker (not the container). All write operations
 * require HITL approval. Uses full-scope OAuth (not read-only).
 *
 * Tools: send_email, create_calendar_event
 */

import { z } from "zod";
import { validateEgressUrl } from "../security/network-policy";
import { refreshFullScopeToken } from "../services/google-oauth";
import type { Env } from "../types";
import type { ActionReceipt } from "./registry";

export const SendEmailSchema = z.object({
	to: z.string().email("Invalid email address"),
	subject: z.string().min(1, "Subject is required"),
	body: z.string().min(1, "Body is required"),
});

export const CreateCalendarEventSchema = z.object({
	calendarId: z
		.string()
		.min(1)
		.max(256)
		.refine(
			(v) => v === "primary" || (v.includes("@") && !/[\x00-\x1f]/.test(v)),
			"Must be 'primary' or a calendar email/ID",
		)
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
): Promise<{ content: string; receipt: ActionReceipt }> {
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
	const data = (await res.json()) as Record<string, unknown>;
	const messageId = typeof data.id === "string" ? data.id : undefined;
	const receipt: ActionReceipt = {
		action: "sent",
		resourceId: messageId,
		verified: !!messageId,
		verificationNote: messageId
			? `email sent (id: ${messageId})`
			: "sent but message ID not returned",
	};
	return { content: JSON.stringify(data), receipt };
}

async function createCalendarEventHandler(
	args: z.infer<typeof CreateCalendarEventSchema>,
	env: GoogleWriteEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = CreateCalendarEventSchema.parse(args);
	const token = await getWriteToken(env);

	const calUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(input.calendarId)}/events`;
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
	const data = (await res.json()) as Record<string, unknown>;
	const eventId = typeof data.id === "string" ? data.id : undefined;
	const htmlLink = typeof data.htmlLink === "string" ? data.htmlLink : undefined;
	const receipt: ActionReceipt = {
		action: "created",
		resourceId: eventId,
		resourceUrl: htmlLink,
		verified: !!eventId,
		verificationNote: eventId ? "calendar event created" : "created but event ID not returned",
	};
	return { content: JSON.stringify(data), receipt };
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
	description: "Create a Google Calendar event (requires approval)",
	inputSchema: CreateCalendarEventSchema,
	requiresHitl: true as const,
	credentialKey: "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
	handler: createCalendarEventHandler,
};
