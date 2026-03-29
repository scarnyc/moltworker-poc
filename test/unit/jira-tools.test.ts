import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	createJiraIssue,
	extractJiraIssue,
	extractJiraSearchResults,
	getJiraIssue,
	searchJira,
} from "../../src/tools/jira";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
	ATLASSIAN_API_TOKEN: "ATATT-test-token-123",
	ATLASSIAN_EMAIL: "user@company.com",
	ATLASSIAN_DOMAIN: "company.atlassian.net",
};

describe("Jira Tools", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("searchJira", () => {
		it("calls Jira search API with correct auth", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () =>
					JSON.stringify({ issues: [{ key: "PROJ-1", fields: { summary: "Test" } }] }),
			});

			const result = await searchJira({ jql: "project = PROJ" }, mockEnv);

			expect(mockFetch).toHaveBeenCalledWith(
				expect.stringContaining("company.atlassian.net/rest/api/3/search/jql"),
				expect.objectContaining({
					headers: expect.objectContaining({
						Authorization: expect.stringContaining("Basic"),
					}),
				}),
			);
			expect(result).toHaveProperty("content");
			const parsed = JSON.parse(result.content);
			expect(parsed).toHaveProperty("issues");
		});

		it("validates JQL input — rejects empty string", async () => {
			await expect(searchJira({ jql: "" }, mockEnv)).rejects.toThrow();
		});

		it("encodes JQL in query param", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ issues: [] }),
			});

			await searchJira({ jql: "project = PROJ ORDER BY created DESC" }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("jql=");
			expect(url).toContain("project");
		});

		it("includes all JIRA_SEARCH_FIELDS in search URL", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ issues: [] }),
			});

			await searchJira({ jql: "project = MOL" }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			const fieldsParam = new URL(url).searchParams.get("fields");
			expect(fieldsParam?.split(",").sort()).toEqual([
				"assignee",
				"created",
				"description",
				"key",
				"priority",
				"status",
				"summary",
				"updated",
			]);
		});

		it("includes fields parameter in getJiraIssue URL", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ key: "MOL-1", fields: { summary: "Test" } }),
			});

			await getJiraIssue({ key: "MOL-1" }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			const fieldsParam = new URL(url).searchParams.get("fields");
			expect(fieldsParam?.split(",").sort()).toEqual([
				"assignee",
				"created",
				"description",
				"key",
				"priority",
				"status",
				"summary",
				"updated",
			]);
		});

		it("throws on API error", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 401,
				statusText: "Unauthorized",
				text: async () => "",
			});

			await expect(searchJira({ jql: "project = PROJ" }, mockEnv)).rejects.toThrow(
				"Jira search failed: 401 Unauthorized",
			);
		});

		it("includes Jira error details in thrown message", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 400,
				statusText: "Bad Request",
				text: async () => JSON.stringify({ errorMessages: ["Invalid JQL query"], errors: {} }),
			});

			await expect(searchJira({ jql: "bad jql !!!" }, mockEnv)).rejects.toThrow(
				"Invalid JQL query",
			);
		});

		it("handles non-JSON error response body", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 502,
				statusText: "Bad Gateway",
				text: async () => "<html>Bad Gateway</html>",
			});

			await expect(searchJira({ jql: "project = PROJ" }, mockEnv)).rejects.toThrow(
				"Jira search failed: 502 Bad Gateway",
			);
		});

		it("handles non-JSON success response", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => "<html>Login Page</html>",
			});

			await expect(searchJira({ jql: "project = PROJ" }, mockEnv)).rejects.toThrow(
				"response was not valid JSON",
			);
		});

		it("handles malformed errorMessages (non-array)", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 400,
				statusText: "Bad Request",
				text: async () => JSON.stringify({ errorMessages: "not an array" }),
			});

			await expect(searchJira({ jql: "project = PROJ" }, mockEnv)).rejects.toThrow(
				"Jira search failed: 400 Bad Request",
			);
		});

		it("handles malformed errors (array instead of object)", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 400,
				statusText: "Bad Request",
				text: async () => JSON.stringify({ errorMessages: [], errors: ["not", "an", "object"] }),
			});

			await expect(searchJira({ jql: "project = PROJ" }, mockEnv)).rejects.toThrow(
				"Jira search failed: 400 Bad Request",
			);
		});
	});

	describe("getJiraIssue", () => {
		it("fetches single issue by key", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ key: "PROJ-1", fields: { summary: "Test" } }),
			});

			const result = await getJiraIssue({ key: "PROJ-1" }, mockEnv);
			expect(result).toHaveProperty("content");
			const parsed = JSON.parse(result.content);
			expect(parsed).toHaveProperty("key", "PROJ-1");
		});

		it("validates issue key format — rejects lowercase", async () => {
			await expect(getJiraIssue({ key: "proj-1" }, mockEnv)).rejects.toThrow();
		});

		it("validates issue key format — rejects plain text", async () => {
			await expect(getJiraIssue({ key: "invalid" }, mockEnv)).rejects.toThrow();
		});

		it("includes Jira error details in thrown message", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 404,
				statusText: "Not Found",
				text: async () =>
					JSON.stringify({
						errorMessages: ["Issue does not exist or you do not have permission to see it."],
						errors: {},
					}),
			});

			await expect(getJiraIssue({ key: "PROJ-999" }, mockEnv)).rejects.toThrow(
				"Issue does not exist",
			);
		});

		it("handles non-JSON success response", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => "<html>Login Page</html>",
			});

			await expect(getJiraIssue({ key: "PROJ-1" }, mockEnv)).rejects.toThrow(
				"response was not valid JSON",
			);
		});

		it("calls correct URL with issue key", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ key: "ABC-42", fields: {} }),
			});

			await getJiraIssue({ key: "ABC-42" }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("/rest/api/3/issue/ABC-42");
		});
	});

	describe("ATLASSIAN_DOMAIN validation", () => {
		it("rejects non-atlassian.net domain (evil.com)", async () => {
			const evilEnv = { ...mockEnv, ATLASSIAN_DOMAIN: "evil.com" };
			await expect(searchJira({ jql: "project = PROJ" }, evilEnv)).rejects.toThrow(
				"Invalid ATLASSIAN_DOMAIN",
			);
		});

		it("rejects subdomain injection (evil.com.atlassian.net.evil.com)", async () => {
			const evilEnv = {
				...mockEnv,
				ATLASSIAN_DOMAIN: "evil.com.atlassian.net.evil.com",
			};
			await expect(searchJira({ jql: "project = PROJ" }, evilEnv)).rejects.toThrow(
				"Invalid ATLASSIAN_DOMAIN",
			);
		});

		it("accepts valid company.atlassian.net domain", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ issues: [] }),
			});
			const validEnv = { ...mockEnv, ATLASSIAN_DOMAIN: "company.atlassian.net" };
			// Should not throw — valid domain
			await expect(searchJira({ jql: "project = PROJ" }, validEnv)).resolves.toBeDefined();
		});
	});

	describe("createJiraIssue", () => {
		it("is marked as requiring HITL", () => {
			expect(createJiraIssue.requiresHitl).toBe(true);
		});

		it("creates issue with correct payload", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ key: "PROJ-2", self: "https://..." }),
			});

			const result = await createJiraIssue.handler(
				{
					project: "PROJ",
					summary: "New issue",
					issueType: "Task",
					description: "Details",
				},
				mockEnv,
			);

			expect(mockFetch).toHaveBeenCalledWith(
				expect.stringContaining("/rest/api/3/issue"),
				expect.objectContaining({ method: "POST" }),
			);
			expect(result).toHaveProperty("content");
			const parsed = JSON.parse(result.content);
			expect(parsed).toHaveProperty("key");
		});

		it("sends correct JSON body with project and summary", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ key: "PROJ-3", self: "https://..." }),
			});

			await createJiraIssue.handler(
				{ project: "PROJ", summary: "My issue", issueType: "Bug" },
				mockEnv,
			);

			const callBody = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
			expect(callBody.fields.project.key).toBe("PROJ");
			expect(callBody.fields.summary).toBe("My issue");
			expect(callBody.fields.issuetype.name).toBe("Bug");
		});

		it("throws on API error", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 400,
				statusText: "Bad Request",
				text: async () => "",
			});

			await expect(
				createJiraIssue.handler({ project: "PROJ", summary: "Test" }, mockEnv),
			).rejects.toThrow("Jira create failed: 400 Bad Request");
		});

		it("includes field-level errors in thrown message", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 400,
				statusText: "Bad Request",
				text: async () =>
					JSON.stringify({ errorMessages: [], errors: { summary: "Field is required" } }),
			});

			await expect(
				createJiraIssue.handler({ project: "PROJ", summary: "Test" }, mockEnv),
			).rejects.toThrow("summary: Field is required");
		});
	});

	describe("extractJiraSearchResults", () => {
		it("returns only essential fields from issues", () => {
			const fullResponse = {
				expand: "schema,names",
				startAt: 0,
				maxResults: 20,
				total: 2,
				issues: [
					{
						id: "10001",
						self: "https://company.atlassian.net/rest/api/3/issue/10001",
						key: "PROJ-1",
						fields: {
							summary: "Fix login bug",
							status: { name: "In Progress", id: "3", statusCategory: { name: "In Progress" } },
							assignee: { displayName: "Alice", accountId: "abc123", emailAddress: "alice@co.com" },
							priority: { name: "High", id: "2", iconUrl: "https://..." },
							description: "Short description",
							created: "2026-03-20T10:00:00.000Z",
							updated: "2026-03-25T15:30:00.000Z",
							issuetype: { name: "Bug", id: "1" },
							reporter: { displayName: "Bob", accountId: "def456" },
							customfield_10001: "sprint-1",
							resolution: null,
							votes: { votes: 3 },
						},
						changelog: { histories: [] },
					},
					{
						id: "10002",
						self: "https://company.atlassian.net/rest/api/3/issue/10002",
						key: "PROJ-2",
						fields: {
							summary: "Add auth",
							status: { name: "To Do" },
							assignee: null,
							priority: { name: "Medium" },
							description: null,
							created: "2026-03-21T08:00:00.000Z",
							updated: "2026-03-21T08:00:00.000Z",
						},
					},
				],
			};

			const result = extractJiraSearchResults(fullResponse);

			expect(result.total).toBe(2);
			expect(result.issues).toHaveLength(2);

			// First issue — essential fields only
			expect(result.issues[0]).toEqual({
				key: "PROJ-1",
				summary: "Fix login bug",
				status: "In Progress",
				assignee: "Alice",
				priority: "High",
				description: "Short description",
				created: "2026-03-20T10:00:00.000Z",
				updated: "2026-03-25T15:30:00.000Z",
			});

			// Should NOT have extra fields
			expect(result.issues[0]).not.toHaveProperty("id");
			expect(result.issues[0]).not.toHaveProperty("self");
			expect(result.issues[0]).not.toHaveProperty("changelog");
			expect(result).not.toHaveProperty("expand");

			// Second issue — null assignee
			expect(result.issues[1].assignee).toBeUndefined();
			expect(result.issues[1].description).toBeUndefined();
		});

		it("truncates description to 200 chars", () => {
			const longDesc = "X".repeat(400);
			const data = {
				total: 1,
				issues: [
					{
						key: "PROJ-1",
						fields: {
							summary: "Issue",
							status: { name: "Open" },
							description: longDesc,
							created: "2026-03-20T10:00:00.000Z",
							updated: "2026-03-20T10:00:00.000Z",
						},
					},
				],
			};

			const result = extractJiraSearchResults(data);

			expect(result.issues[0].description).toHaveLength(200);
		});

		it("handles missing issues array gracefully", () => {
			const result = extractJiraSearchResults({});

			expect(result.issues).toEqual([]);
			expect(result.total).toBe(0);
		});

		it("handles GET /search/jql response format (isLast + nextPageToken, no total)", () => {
			const getResponse = {
				issues: [
					{ key: "MOL-1", fields: { summary: "Epic 1", status: { name: "In Progress" } } },
					{ key: "MOL-2", fields: { summary: "Epic 2", status: { name: "To Do" } } },
				],
				nextPageToken: "abc123",
				isLast: false,
			};

			const result = extractJiraSearchResults(getResponse);

			expect(result.issues).toHaveLength(2);
			expect(result.issues[0].key).toBe("MOL-1");
			// total falls back to issues.length when not present
			expect(result.total).toBe(2);
		});

		it("warns when issues are dropped due to missing key field", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			const data = {
				total: 3,
				issues: [{ id: "10001" }, { id: "10002" }, { id: "10003" }],
			};
			const result = extractJiraSearchResults(data);

			expect(result.issues).toHaveLength(0);
			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("dropped 3/3 issues"));
			// Also warns about total vs extracted mismatch
			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("API returned total=3 but 0 issues extracted"),
			);

			warnSpy.mockRestore();
		});

		it("filters out issues without valid key", () => {
			const data = {
				issues: [
					{ key: "PROJ-1", fields: { summary: "Valid" } },
					{ fields: { summary: "No key" } },
					{ key: 123, fields: { summary: "Numeric key" } },
					"not an object",
					null,
				],
				total: 5,
			};
			const result = extractJiraSearchResults(data);
			expect(result.issues).toHaveLength(1);
			expect(result.issues[0].key).toBe("PROJ-1");
		});
	});

	describe("extractJiraIssue", () => {
		it("returns only essential fields", () => {
			const fullIssue = {
				id: "10001",
				self: "https://company.atlassian.net/rest/api/3/issue/10001",
				key: "PROJ-1",
				fields: {
					summary: "Fix login bug",
					status: { name: "In Progress" },
					assignee: { displayName: "Alice", accountId: "abc123" },
					priority: { name: "High" },
					description: "Detailed description of the bug with steps to reproduce",
					created: "2026-03-20T10:00:00.000Z",
					updated: "2026-03-25T15:30:00.000Z",
					issuetype: { name: "Bug" },
					reporter: { displayName: "Bob" },
					labels: ["backend", "auth"],
					customfield_10001: "sprint data",
				},
				changelog: { histories: [] },
			};

			const result = extractJiraIssue(fullIssue);

			expect(result).toEqual({
				key: "PROJ-1",
				summary: "Fix login bug",
				status: "In Progress",
				assignee: "Alice",
				priority: "High",
				description: "Detailed description of the bug with steps to reproduce",
				created: "2026-03-20T10:00:00.000Z",
				updated: "2026-03-25T15:30:00.000Z",
			});

			expect(result).not.toHaveProperty("id");
			expect(result).not.toHaveProperty("self");
			expect(result).not.toHaveProperty("changelog");
		});

		it("truncates description to 500 chars for single issue", () => {
			const longDesc = "Y".repeat(800);
			const data = {
				key: "PROJ-1",
				fields: {
					summary: "Test",
					status: { name: "Open" },
					description: longDesc,
					created: "2026-03-20T10:00:00.000Z",
					updated: "2026-03-20T10:00:00.000Z",
				},
			};

			const result = extractJiraIssue(data);

			expect(result.description).toHaveLength(500);
		});

		it("handles missing fields gracefully", () => {
			const data = { key: "PROJ-1" };

			const result = extractJiraIssue(data);

			expect(result.key).toBe("PROJ-1");
			expect(result.summary).toBeUndefined();
			expect(result.status).toBeUndefined();
		});

		it("throws on missing key field", () => {
			expect(() => extractJiraIssue({ fields: { summary: "No key" } })).toThrow(
				"missing required 'key' field",
			);
		});

		it("throws on non-string key field", () => {
			expect(() => extractJiraIssue({ key: 123, fields: { summary: "Numeric key" } })).toThrow(
				"missing required 'key' field",
			);
		});

		it("extracts plain text from ADF description object", () => {
			const data = {
				key: "PROJ-1",
				fields: {
					summary: "Test",
					description: {
						type: "doc",
						version: 1,
						content: [
							{
								type: "paragraph",
								content: [{ type: "text", text: "First paragraph." }],
							},
							{
								type: "paragraph",
								content: [{ type: "text", text: "Second paragraph." }],
							},
						],
					},
				},
			};
			const result = extractJiraIssue(data);
			expect(result.description).toContain("First paragraph.");
			expect(result.description).toContain("Second paragraph.");
		});
	});

	describe("searchJira result extraction", () => {
		it("searchJira handler returns only essential fields from issues", async () => {
			const fullResponse = {
				expand: "schema",
				total: 1,
				issues: [
					{
						id: "10001",
						self: "https://...",
						key: "PROJ-1",
						fields: {
							summary: "Test",
							status: { name: "Open" },
							assignee: { displayName: "Alice", accountId: "abc" },
							priority: { name: "High" },
							description: "Desc",
							created: "2026-03-20T10:00:00.000Z",
							updated: "2026-03-20T10:00:00.000Z",
							customfield_10001: "noise",
						},
						changelog: { histories: [] },
					},
				],
			};
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify(fullResponse),
			});

			const result = await searchJira({ jql: "project = PROJ" }, mockEnv);
			const parsed = JSON.parse(result.content);

			expect(parsed.issues[0]).not.toHaveProperty("id");
			expect(parsed.issues[0]).not.toHaveProperty("self");
			expect(parsed.issues[0]).not.toHaveProperty("changelog");
			expect(parsed).not.toHaveProperty("expand");
			expect(parsed.issues[0].key).toBe("PROJ-1");
			expect(parsed.total).toBe(1);
		});
	});

	describe("getJiraIssue result extraction", () => {
		it("getJiraIssue handler returns only essential fields", async () => {
			const fullIssue = {
				id: "10001",
				self: "https://...",
				key: "PROJ-1",
				fields: {
					summary: "Test issue",
					status: { name: "Open" },
					assignee: { displayName: "Bob" },
					priority: { name: "Medium" },
					description: "Issue details",
					created: "2026-03-20T10:00:00.000Z",
					updated: "2026-03-20T10:00:00.000Z",
				},
				changelog: { histories: [] },
			};
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify(fullIssue),
			});

			const result = await getJiraIssue({ key: "PROJ-1" }, mockEnv);
			const parsed = JSON.parse(result.content);

			expect(parsed).not.toHaveProperty("id");
			expect(parsed).not.toHaveProperty("self");
			expect(parsed).not.toHaveProperty("changelog");
			expect(parsed.key).toBe("PROJ-1");
			expect(parsed.summary).toBe("Test issue");
			expect(parsed.status).toBe("Open");
		});
	});
});
