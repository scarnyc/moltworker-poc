import { z } from "zod";

const DEFAULT_TIMEZONE = "America/New_York";

const DateTimeSchema = z.object({
	timezone: z.string().optional(),
});

export async function getCurrentDatetime(
	args: z.infer<typeof DateTimeSchema>,
	_env: unknown,
): Promise<{ content: string; isError?: boolean }> {
	const timezone = args.timezone || DEFAULT_TIMEZONE;

	try {
		const now = new Date();

		const formatter = new Intl.DateTimeFormat("en-US", {
			timeZone: timezone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hour12: false,
			weekday: "long",
			timeZoneName: "longOffset",
		});

		const parts = formatter.formatToParts(now);
		const get = (type: Intl.DateTimeFormatPartTypes): string =>
			parts.find((p) => p.type === type)?.value ?? "";

		const date = `${get("year")}-${get("month")}-${get("day")}`;
		const time = `${get("hour")}:${get("minute")}:${get("second")}`;
		const dayOfWeek = get("weekday");

		// Extract UTC offset from timeZoneName (e.g., "GMT-04:00" → "-04:00")
		const rawOffset = get("timeZoneName"); // e.g., "GMT-04:00" or "GMT+05:30"
		const utcOffset = rawOffset.replace("GMT", "") || "+00:00";

		const iso8601 = `${date}T${time}${utcOffset}`;

		const result = {
			date,
			time,
			timezone,
			dayOfWeek,
			iso8601,
			utcOffset,
			epoch: Math.floor(now.getTime() / 1000),
		};

		return { content: JSON.stringify(result) };
	} catch {
		return {
			content: `Invalid timezone: "${timezone}". Use IANA timezone identifiers (e.g., America/New_York, Europe/London, UTC).`,
			isError: true,
		};
	}
}

export const getCurrentDatetimeTool = {
	name: "get_current_datetime",
	description:
		"Get the current date, time, timezone, and day of week. Always call this before any time-bound action (scheduling, calendar events, deadlines, reminders). Returns ISO 8601 with UTC offset. Default timezone: America/New_York.",
	inputSchema: DateTimeSchema,
	requiresHitl: false as const,
	handler: getCurrentDatetime,
};
