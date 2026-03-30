import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	AddJiraCommentSchema,
	CreateJiraIssueSchema,
	GetJiraBoardSchema,
	RankJiraIssueSchema,
	TransitionJiraIssueSchema,
	UpdateJiraIssueSchema,
} from "../../src/tools/jira";

// Import the tool objects to test handler functions
import {
	addJiraCommentTool,
	createJiraIssueTool,
	getJiraBoardTool,
	rankJiraIssueTool,
	transitionJiraIssueTool,
	updateJiraIssueTool,
} from "../../src/tools/jira";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
	ATLASSIAN_API_TOKEN: "ATATT-test-token-123",
	ATLASSIAN_EMAIL: "user@company.com",
	ATLASSIAN_DOMAIN: "company.atlassian.net",
};

describe("Jira Board Operations", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	// ─── transition_jira_issue ──────────────────────────────────────────

	describe("transition_jira_issue", () => {
		it("resolves transition name and applies it", async () => {
			// 1. GET transitions
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () =>
					JSON.stringify({
						transitions: [
							{ id: "11", name: "To Do" },
							{ id: "21", name: "In Progress" },
							{ id: "31", name: "Done" },
						],
					}),
			});
			// 2. POST transition
			mockFetch.mockResolvedValueOnce({ ok: true, text: async () => "" });
			// 3. GET verify status
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					fields: { status: { name: "In Progress" } },
				}),
			});

			const result = await transitionJiraIssueTool.handler(
				{ issueKey: "MOL-67", transitionName: "In Progress" },
				mockEnv,
			);

			expect(result).toHaveProperty("content");
			expect(result).toHaveProperty("receipt");
			const parsed = JSON.parse(result.content);
			expect(parsed.issueKey).toBe("MOL-67");
			expect(parsed.transitionApplied).toBe("In Progress");
			expect(result.receipt.action).toBe("transitioned");
			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.verificationNote).toBe("status now: In Progress");

			// Verify the POST to transitions endpoint
			const postCall = mockFetch.mock.calls[1];
			expect(postCall?.[1]?.method).toBe("POST");
			const postBody = JSON.parse(postCall?.[1]?.body as string);
			expect(postBody.transition.id).toBe("21");
		});

		it("matches transition name case-insensitively", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () =>
					JSON.stringify({
						transitions: [{ id: "31", name: "Done" }],
					}),
			});
			mockFetch.mockResolvedValueOnce({ ok: true, text: async () => "" });
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ fields: { status: { name: "Done" } } }),
			});

			const result = await transitionJiraIssueTool.handler(
				{ issueKey: "MOL-67", transitionName: "done" },
				mockEnv,
			);

			const parsed = JSON.parse(result.content);
			expect(parsed.transitionApplied).toBe("Done");
		});

		it("throws on unknown transition name with available names", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () =>
					JSON.stringify({
						transitions: [
							{ id: "11", name: "To Do" },
							{ id: "21", name: "In Progress" },
						],
					}),
			});

			await expect(
				transitionJiraIssueTool.handler(
					{ issueKey: "MOL-67", transitionName: "Deployed" },
					mockEnv,
				),
			).rejects.toThrow('Transition "Deployed" not found. Available: To Do, In Progress');
		});

		it("requires approval (requiresHitl)", () => {
			expect(transitionJiraIssueTool.requiresHitl).toBe(true);
		});

		it("validates issue key format", () => {
			const bad = TransitionJiraIssueSchema.safeParse({
				issueKey: "invalid",
				transitionName: "Done",
			});
			expect(bad.success).toBe(false);

			const good = TransitionJiraIssueSchema.safeParse({
				issueKey: "MOL-67",
				transitionName: "Done",
			});
			expect(good.success).toBe(true);
		});
	});

	// ─── update_jira_issue ─────────────────────────────────────────────

	describe("update_jira_issue", () => {
		it("updates with parentKey (epic link)", async () => {
			// PUT update
			mockFetch.mockResolvedValueOnce({ ok: true, text: async () => "" });
			// GET verify
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					fields: {
						parent: { key: "MOL-1" },
						labels: [],
						summary: "Test issue",
						priority: { name: "Medium" },
					},
				}),
			});

			const result = await updateJiraIssueTool.handler(
				{ issueKey: "MOL-67", fields: { parentKey: "MOL-1" } },
				mockEnv,
			);

			expect(result.receipt.action).toBe("updated");
			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.verificationNote).toContain("epic: MOL-1");

			// Verify the PUT body
			const putCall = mockFetch.mock.calls[0];
			expect(putCall?.[1]?.method).toBe("PUT");
			const putBody = JSON.parse(putCall?.[1]?.body as string);
			expect(putBody.fields.parent).toEqual({ key: "MOL-1" });
		});

		it("updates with labels", async () => {
			mockFetch.mockResolvedValueOnce({ ok: true, text: async () => "" });
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					fields: {
						labels: ["security", "backend"],
						summary: "Test",
						priority: { name: "High" },
					},
				}),
			});

			const result = await updateJiraIssueTool.handler(
				{ issueKey: "MOL-67", fields: { labels: ["security", "backend"] } },
				mockEnv,
			);

			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.verificationNote).toContain("labels: [security, backend]");

			const putBody = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
			expect(putBody.fields.labels).toEqual(["security", "backend"]);
		});

		it("updates with priority", async () => {
			mockFetch.mockResolvedValueOnce({ ok: true, text: async () => "" });
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					fields: {
						labels: [],
						summary: "Test",
						priority: { name: "High" },
					},
				}),
			});

			const result = await updateJiraIssueTool.handler(
				{ issueKey: "MOL-67", fields: { priority: "High" } },
				mockEnv,
			);

			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.verificationNote).toContain("priority: High");
		});

		it("throws on API error", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 400,
				statusText: "Bad Request",
				text: async () => "Invalid field",
			});

			await expect(
				updateJiraIssueTool.handler(
					{ issueKey: "MOL-67", fields: { summary: "Updated" } },
					mockEnv,
				),
			).rejects.toThrow("Jira update failed: 400 Bad Request");
		});

		it("requires approval (requiresHitl)", () => {
			expect(updateJiraIssueTool.requiresHitl).toBe(true);
		});

		it("validates parentKey format in schema", () => {
			const result = UpdateJiraIssueSchema.safeParse({
				issueKey: "MOL-67",
				fields: { parentKey: "invalid" },
			});
			expect(result.success).toBe(false);
		});

		it("validates priority enum in schema", () => {
			const bad = UpdateJiraIssueSchema.safeParse({
				issueKey: "MOL-67",
				fields: { priority: "Critical" },
			});
			expect(bad.success).toBe(false);

			const good = UpdateJiraIssueSchema.safeParse({
				issueKey: "MOL-67",
				fields: { priority: "Highest" },
			});
			expect(good.success).toBe(true);
		});
	});

	// ─── add_jira_comment ──────────────────────────────────────────────

	describe("add_jira_comment", () => {
		it("posts comment in ADF format and returns receipt", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ id: "10001", self: "https://..." }),
			});

			const result = await addJiraCommentTool.handler(
				{ issueKey: "MOL-67", body: "This is a test comment" },
				mockEnv,
			);

			expect(result).toHaveProperty("content");
			expect(result).toHaveProperty("receipt");
			expect(result.receipt.action).toBe("commented");
			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.verificationNote).toBe("comment added");

			// Verify ADF body format
			const postCall = mockFetch.mock.calls[0];
			expect(postCall?.[1]?.method).toBe("POST");
			const postBody = JSON.parse(postCall?.[1]?.body as string);
			expect(postBody.body.type).toBe("doc");
			expect(postBody.body.version).toBe(1);
			expect(postBody.body.content[0].content[0].text).toBe("This is a test comment");
		});

		it("calls correct URL with issue key", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ id: "10001" }),
			});

			await addJiraCommentTool.handler({ issueKey: "MOL-67", body: "Comment" }, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("/rest/api/3/issue/MOL-67/comment");
		});

		it("does not require HITL", () => {
			expect(addJiraCommentTool.requiresHitl).toBe(false);
		});

		it("validates body length", () => {
			const tooLong = AddJiraCommentSchema.safeParse({
				issueKey: "MOL-67",
				body: "x".repeat(10001),
			});
			expect(tooLong.success).toBe(false);

			const empty = AddJiraCommentSchema.safeParse({
				issueKey: "MOL-67",
				body: "",
			});
			expect(empty.success).toBe(false);
		});

		it("throws on API error", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 404,
				statusText: "Not Found",
				text: async () =>
					JSON.stringify({
						errorMessages: ["Issue does not exist"],
					}),
			});

			await expect(
				addJiraCommentTool.handler({ issueKey: "MOL-999", body: "Comment" }, mockEnv),
			).rejects.toThrow("Jira comment failed");
		});
	});

	// ─── rank_jira_issue ───────────────────────────────────────────────

	describe("rank_jira_issue", () => {
		it("ranks before another issue using Agile API", async () => {
			mockFetch.mockResolvedValueOnce({ ok: true, text: async () => "" });

			const result = await rankJiraIssueTool.handler(
				{ issueKey: "MOL-67", rankBefore: "MOL-65" },
				mockEnv,
			);

			expect(result.receipt.action).toBe("ranked");
			expect(result.receipt.verificationNote).toBe("ranked before MOL-65");

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("/rest/agile/1.0/issue/rank");

			const body = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
			expect(body.issues).toEqual(["MOL-67"]);
			expect(body.rankBeforeIssue).toBe("MOL-65");
		});

		it("ranks after another issue", async () => {
			mockFetch.mockResolvedValueOnce({ ok: true, text: async () => "" });

			const result = await rankJiraIssueTool.handler(
				{ issueKey: "MOL-67", rankAfter: "MOL-70" },
				mockEnv,
			);

			expect(result.receipt.verificationNote).toBe("ranked after MOL-70");

			const body = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
			expect(body.rankAfterIssue).toBe("MOL-70");
			expect(body.rankBeforeIssue).toBeUndefined();
		});

		it("rejects when neither rankBefore nor rankAfter is provided", () => {
			const result = RankJiraIssueSchema.safeParse({
				issueKey: "MOL-67",
			});
			expect(result.success).toBe(false);
			if (!result.success) {
				expect(result.error.issues[0].message).toContain("rankBefore or rankAfter");
			}
		});

		it("uses PUT method for ranking", async () => {
			mockFetch.mockResolvedValueOnce({ ok: true, text: async () => "" });

			await rankJiraIssueTool.handler({ issueKey: "MOL-67", rankBefore: "MOL-65" }, mockEnv);

			expect(mockFetch.mock.calls[0]?.[1]?.method).toBe("PUT");
		});

		it("does not require HITL", () => {
			expect(rankJiraIssueTool.requiresHitl).toBe(false);
		});

		it("throws on API error", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 403,
				statusText: "Forbidden",
				text: async () => "Ranking not allowed",
			});

			await expect(
				rankJiraIssueTool.handler({ issueKey: "MOL-67", rankBefore: "MOL-65" }, mockEnv),
			).rejects.toThrow("Jira rank failed: 403 Forbidden");
		});
	});

	// ─── get_jira_board ────────────────────────────────────────────────

	describe("get_jira_board", () => {
		it("groups issues by status column", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () =>
					JSON.stringify({
						total: 4,
						issues: [
							{
								key: "MOL-1",
								fields: {
									summary: "Epic v.3",
									status: { name: "In Progress" },
									priority: { name: "High" },
									parent: { key: "MOL-1" },
									labels: ["security"],
									assignee: { displayName: "Alice" },
								},
							},
							{
								key: "MOL-10",
								fields: {
									summary: "Task A",
									status: { name: "To Do" },
									priority: { name: "Medium" },
									parent: null,
									labels: [],
									assignee: null,
								},
							},
							{
								key: "MOL-11",
								fields: {
									summary: "Task B",
									status: { name: "To Do" },
									priority: { name: "Low" },
									parent: null,
									labels: ["backend"],
									assignee: { displayName: "Bob" },
								},
							},
							{
								key: "MOL-20",
								fields: {
									summary: "Task C",
									status: { name: "Done" },
									priority: { name: "Medium" },
									parent: { key: "MOL-2" },
									labels: [],
									assignee: null,
								},
							},
						],
					}),
			});

			const result = await getJiraBoardTool.handler({}, mockEnv);

			const parsed = JSON.parse(result.content);
			expect(parsed.total).toBe(4);
			expect(Object.keys(parsed.columns)).toEqual(
				expect.arrayContaining(["In Progress", "To Do", "Done"]),
			);
			expect(parsed.columns["To Do"]).toHaveLength(2);
			expect(parsed.columns["In Progress"]).toHaveLength(1);
			expect(parsed.columns.Done).toHaveLength(1);

			// Check issue shape
			const todoIssue = parsed.columns["To Do"][0];
			expect(todoIssue.key).toBe("MOL-10");
			expect(todoIssue.summary).toBe("Task A");
			expect(todoIssue.status).toBe("To Do");
		});

		it("handles empty board", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ total: 0, issues: [] }),
			});

			const result = await getJiraBoardTool.handler({}, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.total).toBe(0);
			expect(parsed.columns).toEqual({});
		});

		it("uses JQL ordering by rank ASC", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ total: 0, issues: [] }),
			});

			await getJiraBoardTool.handler({}, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("project%20%3D%20MOL%20ORDER%20BY%20rank%20ASC");
		});

		it("includes parent and labels in search fields", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ total: 0, issues: [] }),
			});

			await getJiraBoardTool.handler({}, mockEnv);

			const url = mockFetch.mock.calls[0]?.[0] as string;
			expect(url).toContain("parent");
			expect(url).toContain("labels");
		});

		it("is summarizable", () => {
			expect(getJiraBoardTool.summarizable).toBe(true);
		});

		it("does not require HITL", () => {
			expect(getJiraBoardTool.requiresHitl).toBe(false);
		});

		it("defaults maxResults to 50", () => {
			const result = GetJiraBoardSchema.parse({});
			expect(result.maxResults).toBe(50);
		});

		it("rejects maxResults > 100", () => {
			const result = GetJiraBoardSchema.safeParse({ maxResults: 200 });
			expect(result.success).toBe(false);
		});
	});

	// ─── create_jira_issue (extended) ──────────────────────────────────

	describe("create_jira_issue (extended with parentKey and labels)", () => {
		it("creates issue with parentKey and labels", async () => {
			// POST create
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ key: "MOL-68", self: "https://..." }),
			});
			// GET verify
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					fields: {
						parent: { key: "MOL-1" },
						labels: ["security", "v8"],
						status: { name: "To Do" },
					},
				}),
			});

			const result = await createJiraIssueTool.handler(
				{
					project: "MOL",
					summary: "New security task",
					issueType: "Task",
					parentKey: "MOL-1",
					labels: ["security", "v8"],
				},
				mockEnv,
			);

			expect(result).toHaveProperty("receipt");
			expect(result.receipt.action).toBe("created");
			expect(result.receipt.resourceId).toBe("MOL-68");
			expect(result.receipt.resourceUrl).toContain("/browse/MOL-68");
			expect(result.receipt.verified).toBe(true);
			expect(result.receipt.verificationNote).toContain("epic: MOL-1");
			expect(result.receipt.verificationNote).toContain("labels: [security, v8]");

			// Verify POST body includes parent and labels
			const postBody = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
			expect(postBody.fields.parent).toEqual({ key: "MOL-1" });
			expect(postBody.fields.labels).toEqual(["security", "v8"]);
		});

		it("creates issue without parentKey or labels (backwards compatible)", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ key: "MOL-69" }),
			});
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					fields: { labels: [], status: { name: "To Do" } },
				}),
			});

			const result = await createJiraIssueTool.handler(
				{ project: "MOL", summary: "Simple task" },
				mockEnv,
			);

			const postBody = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
			expect(postBody.fields.parent).toBeUndefined();
			expect(postBody.fields.labels).toBeUndefined();
			expect(result.receipt.verified).toBe(true);
		});

		it("validates parentKey format in schema", () => {
			const result = CreateJiraIssueSchema.safeParse({
				project: "MOL",
				summary: "Test",
				parentKey: "invalid",
			});
			expect(result.success).toBe(false);
		});

		it("limits labels to 10 items", () => {
			const result = CreateJiraIssueSchema.safeParse({
				project: "MOL",
				summary: "Test",
				labels: Array.from({ length: 11 }, (_, i) => `label${i}`),
			});
			expect(result.success).toBe(false);
		});

		it("receipt shows unverified when verification fetch fails", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				text: async () => JSON.stringify({ key: "MOL-70" }),
			});
			// Verification fails
			mockFetch.mockRejectedValueOnce(new Error("Network error"));

			const result = await createJiraIssueTool.handler(
				{ project: "MOL", summary: "Test" },
				mockEnv,
			);

			expect(result.receipt.verified).toBe(false);
			expect(result.receipt.verificationNote).toBe("postcondition check pending");
		});
	});
});
