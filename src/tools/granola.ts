import { z } from "zod";
import type { Env } from "../types";

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const ListGranolaMeetingsSchema = z.object({
	date: z.string().regex(ISO_DATE_REGEX, "Date must be YYYY-MM-DD format"),
});

export const GetGranolaMeetingSchema = z.object({
	id: z.string().min(1, "Meeting ID is required"),
});

const GRANOLA_BASE_URL = "https://api.granola.ai/v1";

function granolaHeaders(env: Pick<Env, "GRANOLA_API_KEY">): Record<string, string> {
	return {
		Authorization: `Bearer ${env.GRANOLA_API_KEY}`,
		Accept: "application/json",
	};
}

export async function listGranolaMeetings(
	args: z.infer<typeof ListGranolaMeetingsSchema>,
	env: Pick<Env, "GRANOLA_API_KEY">,
): Promise<{ content: string }> {
	const input = ListGranolaMeetingsSchema.parse(args);
	const url = `${GRANOLA_BASE_URL}/meetings?date=${input.date}`;

	const res = await fetch(url, { headers: granolaHeaders(env) });
	if (!res.ok) {
		throw new Error(`Granola list failed: ${res.status} ${res.statusText}`);
	}
	const data = await res.json();
	return { content: JSON.stringify(data) };
}

export async function getGranolaMeeting(
	args: z.infer<typeof GetGranolaMeetingSchema>,
	env: Pick<Env, "GRANOLA_API_KEY">,
): Promise<{ content: string }> {
	const input = GetGranolaMeetingSchema.parse(args);
	const url = `${GRANOLA_BASE_URL}/meetings/${input.id}`;

	const res = await fetch(url, { headers: granolaHeaders(env) });
	if (!res.ok) {
		throw new Error(`Granola fetch failed: ${res.status} ${res.statusText}`);
	}
	const data = await res.json();
	return { content: JSON.stringify(data) };
}

export const listGranolaMeetingsTool = {
	name: "list_granola_meetings",
	description: "List Granola meetings for a specific date",
	inputSchema: ListGranolaMeetingsSchema,
	requiresHitl: false as const,
	credentialKey: "GRANOLA_API_KEY",
	handler: listGranolaMeetings,
};

export const getGranolaMeetingTool = {
	name: "get_granola_meeting",
	description: "Get a single Granola meeting with transcript",
	inputSchema: GetGranolaMeetingSchema,
	requiresHitl: false as const,
	credentialKey: "GRANOLA_API_KEY",
	handler: getGranolaMeeting,
};
