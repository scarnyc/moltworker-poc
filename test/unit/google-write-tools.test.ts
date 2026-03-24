import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	CreateCalendarEventSchema,
	createCalendarEvent,
	createKeepNote,
	createKeepNoteTool,
	deleteKeepNote,
	deleteKeepNoteTool,
	sendEmail,
} from "../../src/tools/google-write";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
	GOOGLE_CLIENT_ID: "client-id",
	GOOGLE_CLIENT_SECRET: "client-secret",
	GOOGLE_FULL_SCOPE_REFRESH_TOKEN: "refresh-token-full",
};

function mockTokenRefresh(): void {
	mockFetch.mockResolvedValueOnce({
		ok: true,
		json: async () => ({
			access_token: "ya29.write-token",
			expires_in: 3600,
			token_type: "Bearer",
		}),
	});
}

describe("Google Write Tools", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("sendEmail", () => {
		it("is marked as requiring HITL", () => {
			expect(sendEmail.requiresHitl).toBe(true);
		});

		it("refreshes full-scope token then sends email", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "msg-123", threadId: "thread-456" }),
			});

			await sendEmail.handler(
				{ to: "boss@company.com", subject: "Report", body: "Here it is." },
				mockEnv,
			);

			// First call: token refresh
			expect(mockFetch.mock.calls[0]?.[0]).toBe("https://oauth2.googleapis.com/token");

			// Second call: Gmail send
			expect(mockFetch.mock.calls[1]?.[0]).toContain("gmail.googleapis.com");
			expect(mockFetch.mock.calls[1]?.[1]).toHaveProperty("method", "POST");
		});

		it("injects Bearer token into Gmail request", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "msg-456" }),
			});

			await sendEmail.handler({ to: "test@example.com", subject: "Hello", body: "World" }, mockEnv);

			const gmailHeaders = mockFetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
			expect(gmailHeaders.Authorization).toBe("Bearer ya29.write-token");
		});

		it("validates email address format", async () => {
			await expect(
				sendEmail.handler({ to: "not-an-email", subject: "Test", body: "Test" }, mockEnv),
			).rejects.toThrow();
		});

		it("validates subject is non-empty", async () => {
			await expect(
				sendEmail.handler({ to: "user@example.com", subject: "", body: "Body" }, mockEnv),
			).rejects.toThrow();
		});

		it("validates body is non-empty", async () => {
			await expect(
				sendEmail.handler({ to: "user@example.com", subject: "Subj", body: "" }, mockEnv),
			).rejects.toThrow();
		});

		it("returns content field on success", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "msg-789", threadId: "t-999" }),
			});

			const result = await sendEmail.handler(
				{ to: "user@example.com", subject: "Hello", body: "World" },
				mockEnv,
			);
			expect(result).toHaveProperty("content");
			const parsed = JSON.parse(result.content);
			expect(parsed).toHaveProperty("id");
		});

		it("throws on Gmail API error", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 403,
				statusText: "Forbidden",
			});

			await expect(
				sendEmail.handler({ to: "user@example.com", subject: "Hello", body: "World" }, mockEnv),
			).rejects.toThrow("Gmail send failed: 403 Forbidden");
		});
	});

	describe("createCalendarEvent", () => {
		it("is marked as requiring HITL", () => {
			expect(createCalendarEvent.requiresHitl).toBe(true);
		});

		it("creates calendar event with correct payload", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "event-123", htmlLink: "https://..." }),
			});

			await createCalendarEvent.handler(
				{
					summary: "Meeting",
					startTime: "2026-03-18T10:00:00Z",
					endTime: "2026-03-18T11:00:00Z",
					description: "Team sync",
				},
				mockEnv,
			);

			// Second call (after token refresh): Calendar API
			expect(mockFetch.mock.calls[1]?.[0]).toContain("googleapis.com/calendar");
			expect(mockFetch.mock.calls[1]?.[1]).toHaveProperty("method", "POST");
		});

		it("sends correct event body to Calendar API", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "event-456" }),
			});

			await createCalendarEvent.handler(
				{
					summary: "Team Sync",
					startTime: "2026-03-18T10:00:00Z",
					endTime: "2026-03-18T11:00:00Z",
					attendees: ["alice@example.com", "bob@example.com"],
				},
				mockEnv,
			);

			const body = JSON.parse(mockFetch.mock.calls[1]?.[1]?.body as string);
			expect(body.summary).toBe("Team Sync");
			expect(body.start.dateTime).toBe("2026-03-18T10:00:00Z");
			expect(body.end.dateTime).toBe("2026-03-18T11:00:00Z");
			expect(body.attendees).toEqual([
				{ email: "alice@example.com" },
				{ email: "bob@example.com" },
			]);
		});

		it("validates startTime must be ISO 8601", async () => {
			await expect(
				createCalendarEvent.handler(
					{ summary: "Meeting", startTime: "not-a-date", endTime: "2026-03-18T11:00:00Z" },
					mockEnv,
				),
			).rejects.toThrow();
		});

		it("validates attendee email addresses", async () => {
			await expect(
				createCalendarEvent.handler(
					{
						summary: "Meeting",
						startTime: "2026-03-18T10:00:00Z",
						endTime: "2026-03-18T11:00:00Z",
						attendees: ["not-an-email"],
					},
					mockEnv,
				),
			).rejects.toThrow();
		});

		it("returns content field on success", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "event-789", htmlLink: "https://..." }),
			});

			const result = await createCalendarEvent.handler(
				{
					summary: "Stand-up",
					startTime: "2026-03-18T09:00:00Z",
					endTime: "2026-03-18T09:15:00Z",
				},
				mockEnv,
			);
			expect(result).toHaveProperty("content");
			const parsed = JSON.parse(result.content);
			expect(parsed).toHaveProperty("id");
		});

		it("throws on Calendar API error", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 400,
				statusText: "Bad Request",
			});

			await expect(
				createCalendarEvent.handler(
					{
						summary: "Meeting",
						startTime: "2026-03-18T10:00:00Z",
						endTime: "2026-03-18T11:00:00Z",
					},
					mockEnv,
				),
			).rejects.toThrow('Calendar create failed for "primary": 400 Bad Request');
		});
	});

	describe("CreateCalendarEventSchema", () => {
		it("defaults calendarId to 'primary' when omitted", () => {
			const result = CreateCalendarEventSchema.parse({
				summary: "Meeting",
				startTime: "2026-03-25T10:00:00Z",
				endTime: "2026-03-25T11:00:00Z",
			});
			expect(result.calendarId).toBe("primary");
		});

		it("accepts valid email as calendarId", () => {
			const result = CreateCalendarEventSchema.parse({
				calendarId: "billyscardino@gmail.com",
				summary: "Meeting",
				startTime: "2026-03-25T10:00:00Z",
				endTime: "2026-03-25T11:00:00Z",
			});
			expect(result.calendarId).toBe("billyscardino@gmail.com");
		});

		it("accepts 'primary' as explicit calendarId", () => {
			const result = CreateCalendarEventSchema.parse({
				calendarId: "primary",
				summary: "Meeting",
				startTime: "2026-03-25T10:00:00Z",
				endTime: "2026-03-25T11:00:00Z",
			});
			expect(result.calendarId).toBe("primary");
		});

		it("rejects calendarId without @ sign", () => {
			expect(() =>
				CreateCalendarEventSchema.parse({
					calendarId: "not-valid",
					summary: "Meeting",
					startTime: "2026-03-25T10:00:00Z",
					endTime: "2026-03-25T11:00:00Z",
				}),
			).toThrow();
		});

		it("rejects empty string calendarId", () => {
			expect(() =>
				CreateCalendarEventSchema.parse({
					calendarId: "",
					summary: "Meeting",
					startTime: "2026-03-25T10:00:00Z",
					endTime: "2026-03-25T11:00:00Z",
				}),
			).toThrow();
		});
	});

	describe("createCalendarEvent calendarId routing", () => {
		it("uses 'primary' in URL when calendarId omitted", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "event-1", htmlLink: "https://..." }),
			});

			await createCalendarEvent.handler(
				{
					summary: "Test",
					startTime: "2026-03-25T10:00:00Z",
					endTime: "2026-03-25T11:00:00Z",
				},
				mockEnv,
			);

			const calendarUrl = mockFetch.mock.calls[1]?.[0] as string;
			expect(calendarUrl).toContain("calendars/primary/events");
		});

		it("uses custom calendarId in URL when specified", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ id: "event-custom-cal", htmlLink: "https://..." }),
			});

			await createCalendarEvent.handler(
				{
					calendarId: "billyscardino@gmail.com",
					summary: "Test",
					startTime: "2026-03-25T10:00:00Z",
					endTime: "2026-03-25T11:00:00Z",
				},
				mockEnv,
			);

			const calendarUrl = mockFetch.mock.calls[1]?.[0] as string;
			expect(calendarUrl).toContain("calendars/billyscardino%40gmail.com/events");
		});

		it("includes calendarId in error message on failure", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 403,
				statusText: "Forbidden",
				json: async () => ({
					error: { message: "The caller does not have permission" },
				}),
			});

			await expect(
				createCalendarEvent.handler(
					{
						calendarId: "colleague@company.com",
						summary: "Test",
						startTime: "2026-03-25T10:00:00Z",
						endTime: "2026-03-25T11:00:00Z",
					},
					mockEnv,
				),
			).rejects.toThrow(
				'Calendar create failed for "colleague@company.com": 403 Forbidden — The caller does not have permission',
			);
		});
	});

	describe("Keep tool metadata", () => {
		it("createKeepNoteTool has correct name and credentialKey", () => {
			expect(createKeepNoteTool.name).toBe("google_keep_create");
			expect(createKeepNoteTool.credentialKey).toBe("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
			expect(createKeepNoteTool.requiresHitl).toBe(true);
		});

		it("deleteKeepNoteTool has correct name and credentialKey", () => {
			expect(deleteKeepNoteTool.name).toBe("google_keep_delete");
			expect(deleteKeepNoteTool.credentialKey).toBe("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
			expect(deleteKeepNoteTool.requiresHitl).toBe(true);
		});
	});

	describe("createKeepNote", () => {
		it("is marked as requiring HITL", () => {
			expect(createKeepNote.requiresHitl).toBe(true);
		});

		it("refreshes full-scope token then creates note", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ name: "notes/new123", title: "Test" }),
			});

			await createKeepNote.handler({ title: "Test Note", body: "Note body content" }, mockEnv);

			expect(mockFetch.mock.calls[0]?.[0]).toBe("https://oauth2.googleapis.com/token");
			expect(mockFetch.mock.calls[1]?.[0]).toBe("https://keep.googleapis.com/v1/notes");
			expect(mockFetch.mock.calls[1]?.[1]).toHaveProperty("method", "POST");
		});

		it("sends correct note body to Keep API", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ name: "notes/new456" }),
			});

			await createKeepNote.handler({ title: "Shopping", body: "Milk, eggs" }, mockEnv);

			const body = JSON.parse(mockFetch.mock.calls[1]?.[1]?.body as string);
			expect(body.title).toBe("Shopping");
			expect(body.body.text.text).toBe("Milk, eggs");
		});

		it("injects Bearer token into Keep request", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ name: "notes/new789" }),
			});

			await createKeepNote.handler({ title: "Token Test", body: "Content" }, mockEnv);

			const headers = mockFetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
			expect(headers.Authorization).toBe("Bearer ya29.write-token");
		});

		it("validates title is non-empty", async () => {
			await expect(
				createKeepNote.handler({ title: "", body: "Content" }, mockEnv),
			).rejects.toThrow();
		});

		it("validates body max length", async () => {
			const longBody = "A".repeat(20001);
			await expect(
				createKeepNote.handler({ title: "Title", body: longBody }, mockEnv),
			).rejects.toThrow();
		});

		it("returns filtered response fields (Invariant #1)", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					name: "notes/result1",
					title: "Created",
					createTime: "2026-03-20T10:00:00Z",
				}),
			});

			const result = await createKeepNote.handler({ title: "New Note", body: "Body" }, mockEnv);
			expect(result).toHaveProperty("content");
			const parsed = JSON.parse(result.content);
			expect(parsed).toEqual({
				noteId: "result1",
				title: "Created",
				createTime: "2026-03-20T10:00:00Z",
			});
		});

		it("throws on Keep API error", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 403,
				statusText: "Forbidden",
			});

			await expect(
				createKeepNote.handler({ title: "Fail", body: "Content" }, mockEnv),
			).rejects.toThrow("Keep create failed: 403 Forbidden");
		});
	});

	describe("deleteKeepNote", () => {
		it("is marked as requiring HITL", () => {
			expect(deleteKeepNote.requiresHitl).toBe(true);
		});

		it("refreshes full-scope token then deletes note", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({}),
			});

			await deleteKeepNote.handler({ noteId: "del123" }, mockEnv);

			expect(mockFetch.mock.calls[0]?.[0]).toBe("https://oauth2.googleapis.com/token");
			expect(mockFetch.mock.calls[1]?.[0]).toBe("https://keep.googleapis.com/v1/notes/del123");
			expect(mockFetch.mock.calls[1]?.[1]).toHaveProperty("method", "DELETE");
		});

		it("returns deleted confirmation", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({}),
			});

			const result = await deleteKeepNote.handler({ noteId: "del456" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed).toEqual({ deleted: true, noteId: "del456" });
		});

		it("validates noteId is non-empty", async () => {
			await expect(deleteKeepNote.handler({ noteId: "" }, mockEnv)).rejects.toThrow();
		});

		it("throws on Keep API error", async () => {
			mockTokenRefresh();
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 404,
				statusText: "Not Found",
			});

			await expect(deleteKeepNote.handler({ noteId: "nonexistent" }, mockEnv)).rejects.toThrow(
				"Keep delete failed: 404 Not Found",
			);
		});
	});
});
