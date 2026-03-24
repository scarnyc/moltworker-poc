import { beforeEach, describe, expect, it, vi } from "vitest";
import { createJiraIssue, getJiraIssue, searchJira } from "../../src/tools/jira";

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
				text: async () => JSON.stringify({ issues: [{ key: "PROJ-1", fields: { summary: "Test" } }] }),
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
				text: async () =>
					JSON.stringify({ errorMessages: [], errors: ["not", "an", "object"] }),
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
				text: async () => JSON.stringify({ errorMessages: ["Issue does not exist or you do not have permission to see it."], errors: {} }),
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
				text: async () => JSON.stringify({ errorMessages: [], errors: { summary: "Field is required" } }),
			});

			await expect(
				createJiraIssue.handler({ project: "PROJ", summary: "Test" }, mockEnv),
			).rejects.toThrow("summary: Field is required");
		});
	});
});
