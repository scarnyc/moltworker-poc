import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	CalendarEventsSchema,
	CalendarListSchema,
	DriveListSchema,
	GmailListSchema,
	calendarEventsTool,
	calendarListTool,
	driveListTool,
	gmailListTool,
	resetTokenCache,
} from "../../src/tools/google-read";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
	GOOGLE_CLIENT_ID: "client-id",
	GOOGLE_CLIENT_SECRET: "client-secret",
	GOOGLE_REFRESH_TOKEN_READONLY: "refresh-token-readonly",
};

/** Enqueue a successful OAuth token refresh response. */
function mockTokenRefresh(): void {
	mockFetch.mockResolvedValueOnce({
		ok: true,
		json: async () => ({
			access_token: "ya29.read-token",
			expires_in: 3600,
			token_type: "Bearer",
		}),
	});
}

// ---------------------------------------------------------------------------
// Tool metadata
// ---------------------------------------------------------------------------

describe("Google Read Tools — metadata", () => {
	it("gmailListTool has requiresHitl: false (read-only)", () => {
		expect(gmailListTool.requiresHitl).toBe(false);
	});

	it("calendarEventsTool has requiresHitl: false (read-only)", () => {
		expect(calendarEventsTool.requiresHitl).toBe(false);
	});

	it("driveListTool has requiresHitl: false (read-only)", () => {
		expect(driveListTool.requiresHitl).toBe(false);
	});

	it("gmailListTool has credentialKey set", () => {
		expect(gmailListTool.credentialKey).toBe("GOOGLE_REFRESH_TOKEN_READONLY");
	});

	it("calendarEventsTool has credentialKey set", () => {
		expect(calendarEventsTool.credentialKey).toBe("GOOGLE_REFRESH_TOKEN_READONLY");
	});

	it("driveListTool has credentialKey set", () => {
		expect(driveListTool.credentialKey).toBe("GOOGLE_REFRESH_TOKEN_READONLY");
	});

	it("calendarListTool has requiresHitl: false (read-only)", () => {
		expect(calendarListTool.requiresHitl).toBe(false);
	});

	it("calendarListTool has credentialKey set", () => {
		expect(calendarListTool.credentialKey).toBe("GOOGLE_REFRESH_TOKEN_READONLY");
	});

	it("tools have correct names", () => {
		expect(gmailListTool.name).toBe("google_gmail_list");
		expect(calendarEventsTool.name).toBe("google_calendar_events");
		expect(calendarListTool.name).toBe("google_calendar_list");
		expect(driveListTool.name).toBe("google_drive_list");
	});
});

// ---------------------------------------------------------------------------
// Zod schema validation
// ---------------------------------------------------------------------------

describe("Zod schemas", () => {
	describe("GmailListSchema", () => {
		it("applies default query when not specified", () => {
			const result = GmailListSchema.parse({});
			expect(result.query).toBe("is:unread newer_than:1d");
		});

		it("applies default maxResults of 20", () => {
			const result = GmailListSchema.parse({});
			expect(result.maxResults).toBe(20);
		});

		it("rejects maxResults above 50", () => {
			expect(() => GmailListSchema.parse({ maxResults: 51 })).toThrow();
		});

		it("rejects maxResults below 1", () => {
			expect(() => GmailListSchema.parse({ maxResults: 0 })).toThrow();
		});

		it("allows custom query", () => {
			const result = GmailListSchema.parse({ query: "from:boss@company.com" });
			expect(result.query).toBe("from:boss@company.com");
		});
	});

	describe("CalendarEventsSchema", () => {
		it("allows empty object (defaults applied at handler level)", () => {
			const result = CalendarEventsSchema.parse({});
			expect(result.calendarId).toBe("primary");
			expect(result.timeMin).toBeUndefined();
			expect(result.timeMax).toBeUndefined();
			expect(result.maxResults).toBe(20);
		});

		it("defaults calendarId to 'primary' when not specified", () => {
			const result = CalendarEventsSchema.parse({});
			expect(result.calendarId).toBe("primary");
		});

		it("accepts custom calendarId", () => {
			const result = CalendarEventsSchema.parse({
				calendarId: "shared@group.calendar.google.com",
			});
			expect(result.calendarId).toBe("shared@group.calendar.google.com");
		});

		it("accepts Google group calendar IDs with # character", () => {
			const result = CalendarEventsSchema.parse({
				calendarId: "en.usa#holiday@group.v.calendar.google.com",
			});
			expect(result.calendarId).toBe("en.usa#holiday@group.v.calendar.google.com");
		});

		it("rejects empty calendarId", () => {
			expect(() => CalendarEventsSchema.parse({ calendarId: "" })).toThrow();
		});

		it("rejects calendarId with control characters", () => {
			expect(() => CalendarEventsSchema.parse({ calendarId: "cal\nid" })).toThrow();
			expect(() => CalendarEventsSchema.parse({ calendarId: "cal\x00id" })).toThrow();
		});

		it("rejects calendarId with control characters even if @ present", () => {
			expect(() =>
				CalendarEventsSchema.parse({ calendarId: "cal\n@id" }),
			).toThrow();
		});

		it("rejects maxResults above 50", () => {
			expect(() => CalendarEventsSchema.parse({ maxResults: 51 })).toThrow();
		});

		it("rejects maxResults below 1", () => {
			expect(() => CalendarEventsSchema.parse({ maxResults: 0 })).toThrow();
		});

		it("allows explicit time range", () => {
			const result = CalendarEventsSchema.parse({
				timeMin: "2026-03-18T00:00:00Z",
				timeMax: "2026-03-19T00:00:00Z",
			});
			expect(result.timeMin).toBe("2026-03-18T00:00:00Z");
			expect(result.timeMax).toBe("2026-03-19T00:00:00Z");
		});
	});

	describe("CalendarListSchema", () => {
		it("applies default maxResults of 100", () => {
			const result = CalendarListSchema.parse({});
			expect(result.maxResults).toBe(100);
		});

		it("rejects maxResults above 250", () => {
			expect(() => CalendarListSchema.parse({ maxResults: 251 })).toThrow();
		});

		it("rejects maxResults below 1", () => {
			expect(() => CalendarListSchema.parse({ maxResults: 0 })).toThrow();
		});
	});

	describe("DriveListSchema", () => {
		it("applies default query when not specified", () => {
			const result = DriveListSchema.parse({});
			expect(result.query).toBe("trashed = false");
		});

		it("applies default maxResults of 20", () => {
			const result = DriveListSchema.parse({});
			expect(result.maxResults).toBe(20);
		});

		it("rejects maxResults above 50", () => {
			expect(() => DriveListSchema.parse({ maxResults: 51 })).toThrow();
		});

		it("rejects maxResults below 1", () => {
			expect(() => DriveListSchema.parse({ maxResults: 0 })).toThrow();
		});
	});
});

// ---------------------------------------------------------------------------
// gmail_list handler
// ---------------------------------------------------------------------------

describe("gmailListTool.handler", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetTokenCache();
	});

	it("refreshes read-only token then calls Gmail list API", async () => {
		mockTokenRefresh();
		// Gmail list response — no messages
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ messages: [], resultSizeEstimate: 0 }),
		});

		await gmailListTool.handler({}, mockEnv);

		// First call: token refresh
		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://oauth2.googleapis.com/token");
		// Second call: Gmail list
		expect(mockFetch.mock.calls[1]?.[0]).toContain(
			"gmail.googleapis.com/gmail/v1/users/me/messages",
		);
	});

	it("uses default query 'is:unread newer_than:1d' when not specified", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ messages: [], resultSizeEstimate: 0 }),
		});

		await gmailListTool.handler({}, mockEnv);

		const listUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(listUrl).toContain("q=is%3Aunread+newer_than%3A1d");
	});

	it("passes Bearer token in Authorization header", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ messages: [], resultSizeEstimate: 0 }),
		});

		await gmailListTool.handler({}, mockEnv);

		const headers = mockFetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBe("Bearer ya29.read-token");
	});

	it("returns empty messages array when Gmail has no results", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ resultSizeEstimate: 0 }),
		});

		const result = await gmailListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.messages).toEqual([]);
		expect(parsed.totalEstimate).toBe(0);
	});

	it("returns empty messages when messages array is empty", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ messages: [], resultSizeEstimate: 0 }),
		});

		const result = await gmailListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.messages).toEqual([]);
	});

	it("returns message summaries with subject, from, date, snippet", async () => {
		mockTokenRefresh();
		// Gmail list response
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				messages: [{ id: "msg-1", threadId: "t-1" }],
				resultSizeEstimate: 1,
			}),
		});
		// Gmail message detail response
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				id: "msg-1",
				snippet: "Hey, check this out...",
				payload: {
					headers: [
						{ name: "Subject", value: "Project update" },
						{ name: "From", value: "alice@example.com" },
						{ name: "Date", value: "Tue, 18 Mar 2026 10:00:00 -0400" },
					],
				},
			}),
		});

		const result = await gmailListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);

		expect(parsed.messages).toHaveLength(1);
		expect(parsed.messages[0]).toEqual({
			id: "msg-1",
			subject: "Project update",
			from: "alice@example.com",
			date: "Tue, 18 Mar 2026 10:00:00 -0400",
			snippet: "Hey, check this out...",
		});
		expect(parsed.totalEstimate).toBe(1);
	});

	it("handles message with missing headers gracefully", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				messages: [{ id: "msg-2", threadId: "t-2" }],
				resultSizeEstimate: 1,
			}),
		});
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				id: "msg-2",
				snippet: "No headers here",
				payload: {},
			}),
		});

		const result = await gmailListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);

		expect(parsed.messages[0].subject).toBe("(no subject)");
		expect(parsed.messages[0].from).toBe("");
		expect(parsed.messages[0].date).toBe("");
	});

	it("fetches detail for each message in the list", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				messages: [
					{ id: "msg-a", threadId: "t-a" },
					{ id: "msg-b", threadId: "t-b" },
				],
				resultSizeEstimate: 2,
			}),
		});
		// Detail for msg-a
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				id: "msg-a",
				snippet: "First",
				payload: { headers: [{ name: "Subject", value: "First email" }] },
			}),
		});
		// Detail for msg-b
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				id: "msg-b",
				snippet: "Second",
				payload: { headers: [{ name: "Subject", value: "Second email" }] },
			}),
		});

		const result = await gmailListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.messages).toHaveLength(2);
		expect(parsed.messages[0].subject).toBe("First email");
		expect(parsed.messages[1].subject).toBe("Second email");
	});

	it("uses custom query when provided", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ messages: [], resultSizeEstimate: 0 }),
		});

		await gmailListTool.handler({ query: "from:boss@company.com" }, mockEnv);

		const listUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(listUrl).toContain("q=from%3Aboss%40company.com");
	});

	it("throws on Gmail API error", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 403,
			statusText: "Forbidden",
		});

		await expect(gmailListTool.handler({}, mockEnv)).rejects.toThrow(
			"Google API error: 403 Forbidden",
		);
	});

	it("throws on OAuth token refresh failure", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 401,
			statusText: "Unauthorized",
			text: async () => JSON.stringify({ error: "invalid_grant" }),
		});

		await expect(gmailListTool.handler({}, mockEnv)).rejects.toThrow(
			"Google OAuth refresh failed: invalid_grant",
		);
	});
});

// ---------------------------------------------------------------------------
// calendar_events handler
// ---------------------------------------------------------------------------

describe("calendarEventsTool.handler", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetTokenCache();
	});

	it("refreshes token then calls Calendar API", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ items: [] }),
		});

		await calendarEventsTool.handler({}, mockEnv);

		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://oauth2.googleapis.com/token");
		expect(mockFetch.mock.calls[1]?.[0]).toContain(
			"googleapis.com/calendar/v3/calendars/primary/events",
		);
	});

	it("defaults to today's date range when no times specified", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ items: [] }),
		});

		await calendarEventsTool.handler({}, mockEnv);

		const calUrl = mockFetch.mock.calls[1]?.[0] as string;
		// Should contain timeMin and timeMax query params
		expect(calUrl).toContain("timeMin=");
		expect(calUrl).toContain("timeMax=");
		expect(calUrl).toContain("singleEvents=true");
		expect(calUrl).toContain("orderBy=startTime");
	});

	it("uses explicit time range when provided", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ items: [] }),
		});

		await calendarEventsTool.handler(
			{
				timeMin: "2026-03-20T00:00:00Z",
				timeMax: "2026-03-21T00:00:00Z",
			},
			mockEnv,
		);

		const calUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(calUrl).toContain("timeMin=2026-03-20T00%3A00%3A00Z");
		expect(calUrl).toContain("timeMax=2026-03-21T00%3A00%3A00Z");
	});

	it("returns event summaries with start, end, location", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				items: [
					{
						summary: "Team Standup",
						start: { dateTime: "2026-03-18T09:00:00-04:00" },
						end: { dateTime: "2026-03-18T09:15:00-04:00" },
						location: "Zoom",
						description: "Daily sync",
					},
					{
						summary: "Lunch",
						start: { dateTime: "2026-03-18T12:00:00-04:00" },
						end: { dateTime: "2026-03-18T13:00:00-04:00" },
					},
				],
			}),
		});

		const result = await calendarEventsTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);

		expect(parsed.events).toHaveLength(2);
		expect(parsed.events[0]).toEqual({
			summary: "Team Standup",
			start: "2026-03-18T09:00:00-04:00",
			end: "2026-03-18T09:15:00-04:00",
			location: "Zoom",
		});
		expect(parsed.events[1].location).toBeUndefined();
	});

	it("handles all-day events (date instead of dateTime)", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				items: [
					{
						summary: "Company Holiday",
						start: { date: "2026-03-18" },
						end: { date: "2026-03-19" },
					},
				],
			}),
		});

		const result = await calendarEventsTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);

		expect(parsed.events[0].start).toBe("2026-03-18");
		expect(parsed.events[0].end).toBe("2026-03-19");
	});

	it("returns empty events array when calendar has no events", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({}),
		});

		const result = await calendarEventsTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.events).toEqual([]);
	});

	it("returns empty events when items array is empty", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ items: [] }),
		});

		const result = await calendarEventsTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.events).toEqual([]);
	});

	it("throws on Calendar API error", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 500,
			statusText: "Internal Server Error",
		});

		await expect(calendarEventsTool.handler({}, mockEnv)).rejects.toThrow(
			"Google API error: 500 Internal Server Error",
		);
	});

	it("passes Bearer token in Authorization header", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ items: [] }),
		});

		await calendarEventsTool.handler({}, mockEnv);

		const headers = mockFetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBe("Bearer ya29.read-token");
	});

	it("uses custom calendarId in Calendar API URL", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ items: [] }),
		});

		await calendarEventsTool.handler({ calendarId: "shared@group.calendar.google.com" }, mockEnv);

		const calUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(calUrl).toContain("calendars/shared%40group.calendar.google.com/events");
	});

	it("URL-encodes calendarId with special characters", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ items: [] }),
		});

		await calendarEventsTool.handler({ calendarId: "user@example.com" }, mockEnv);

		const calUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(calUrl).toContain("calendars/user%40example.com/events");
		expect(calUrl).not.toContain("calendars/user@example.com/events");
	});

	it("encodes + sign in calendarId correctly", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ items: [] }),
		});

		await calendarEventsTool.handler(
			{ calendarId: "team+eng@company.com" },
			mockEnv,
		);

		const calUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(calUrl).toContain("calendars/team%2Beng%40company.com/events");
	});

	it("includes Google API error detail in thrown error", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 403,
			statusText: "Forbidden",
			json: async () => ({
				error: { message: "The caller does not have permission" },
			}),
		});

		await expect(calendarEventsTool.handler({}, mockEnv)).rejects.toThrow(
			"Google API error: 403 Forbidden — The caller does not have permission",
		);
	});
});

// ---------------------------------------------------------------------------
// calendar_list handler
// ---------------------------------------------------------------------------

describe("calendarListTool.handler", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetTokenCache();
	});

	it("refreshes token then calls calendarList API", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ items: [] }),
		});

		await calendarListTool.handler({}, mockEnv);

		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://oauth2.googleapis.com/token");
		expect(mockFetch.mock.calls[1]?.[0]).toContain(
			"googleapis.com/calendar/v3/users/me/calendarList",
		);
	});

	it("returns calendar list with id, summary, accessRole, primary, timeZone", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				items: [
					{
						id: "user@gmail.com",
						summary: "My Calendar",
						accessRole: "owner",
						primary: true,
						timeZone: "America/New_York",
					},
					{
						id: "team@group.calendar.google.com",
						summary: "Team Calendar",
						accessRole: "reader",
						timeZone: "America/Chicago",
					},
				],
			}),
		});

		const result = await calendarListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);

		expect(parsed.calendars).toHaveLength(2);
		expect(parsed.calendars[0]).toEqual({
			id: "user@gmail.com",
			summary: "My Calendar",
			accessRole: "owner",
			primary: true,
			timeZone: "America/New_York",
		});
		expect(parsed.calendars[1]).toEqual({
			id: "team@group.calendar.google.com",
			summary: "Team Calendar",
			accessRole: "reader",
			primary: false,
			timeZone: "America/Chicago",
		});
	});

	it("returns empty calendars array when no calendars", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({}),
		});

		const result = await calendarListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.calendars).toEqual([]);
	});

	it("passes Bearer token in Authorization header", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ items: [] }),
		});

		await calendarListTool.handler({}, mockEnv);

		const headers = mockFetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBe("Bearer ya29.read-token");
	});

	it("throws on calendarList API error", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 403,
			statusText: "Forbidden",
		});

		await expect(calendarListTool.handler({}, mockEnv)).rejects.toThrow(
			"Google API error: 403 Forbidden",
		);
	});
});

// ---------------------------------------------------------------------------
// drive_list handler
// ---------------------------------------------------------------------------

describe("driveListTool.handler", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetTokenCache();
	});

	it("refreshes token then calls Drive API", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ files: [] }),
		});

		await driveListTool.handler({}, mockEnv);

		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://oauth2.googleapis.com/token");
		expect(mockFetch.mock.calls[1]?.[0]).toContain("googleapis.com/drive/v3/files");
	});

	it("uses correct fields and ordering in Drive API call", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ files: [] }),
		});

		await driveListTool.handler({}, mockEnv);

		const driveUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(driveUrl).toContain("fields=files");
		expect(driveUrl).toContain("orderBy=modifiedTime+desc");
	});

	it("uses default query 'trashed = false' when not specified", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ files: [] }),
		});

		await driveListTool.handler({}, mockEnv);

		const driveUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(driveUrl).toContain("q=trashed+%3D+false");
	});

	it("returns files from Drive API response", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				files: [
					{
						id: "file-1",
						name: "Report.pdf",
						mimeType: "application/pdf",
						modifiedTime: "2026-03-18T08:00:00Z",
						webViewLink: "https://drive.google.com/file/d/file-1",
					},
					{
						id: "file-2",
						name: "Notes.docx",
						mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
						modifiedTime: "2026-03-17T15:00:00Z",
						webViewLink: "https://drive.google.com/file/d/file-2",
					},
				],
			}),
		});

		const result = await driveListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);

		expect(parsed.files).toHaveLength(2);
		expect(parsed.files[0].name).toBe("Report.pdf");
		expect(parsed.files[1].name).toBe("Notes.docx");
		expect(parsed.files[0]).toHaveProperty("id");
		expect(parsed.files[0]).toHaveProperty("mimeType");
		expect(parsed.files[0]).toHaveProperty("modifiedTime");
		expect(parsed.files[0]).toHaveProperty("webViewLink");
	});

	it("returns empty files array when Drive has no results", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({}),
		});

		const result = await driveListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.files).toEqual([]);
	});

	it("returns empty files when files array is empty", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ files: [] }),
		});

		const result = await driveListTool.handler({}, mockEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.files).toEqual([]);
	});

	it("uses custom query when provided", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ files: [] }),
		});

		await driveListTool.handler({ query: "mimeType='application/pdf'" }, mockEnv);

		const driveUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(driveUrl).toContain("q=mimeType");
	});

	it("throws on Drive API error", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 404,
			statusText: "Not Found",
		});

		await expect(driveListTool.handler({}, mockEnv)).rejects.toThrow(
			"Google API error: 404 Not Found",
		);
	});

	it("passes Bearer token in Authorization header", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ files: [] }),
		});

		await driveListTool.handler({}, mockEnv);

		const headers = mockFetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBe("Bearer ya29.read-token");
	});

	it("sends custom maxResults as pageSize", async () => {
		mockTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ files: [] }),
		});

		await driveListTool.handler({ maxResults: 5 }, mockEnv);

		const driveUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(driveUrl).toContain("pageSize=5");
	});
});
