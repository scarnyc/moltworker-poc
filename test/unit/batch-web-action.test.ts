import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchWebActionDeps } from "../../src/tools/batch-web-action";
import {
	BatchWebActionSchema,
	batchWebAction,
	batchWebActionTool,
} from "../../src/tools/batch-web-action";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

describe("batch_web_action", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	// ─── Tool metadata ───────────────────────────────────────────────

	it("tool name is batch_web_action", () => {
		expect(batchWebActionTool.name).toBe("batch_web_action");
	});

	it("requiresHitl is false (policy engine handles HITL via ask)", () => {
		expect(batchWebActionTool.requiresHitl).toBe(false);
	});

	// ─── Schema validation ───────────────────────────────────────────

	it("validates max 20 actions", () => {
		const actions = Array.from({ length: 21 }, (_, i) => ({
			search_query: `query ${i}`,
		}));
		const result = BatchWebActionSchema.safeParse({ actions });
		expect(result.success).toBe(false);
	});

	it("accepts valid input with search_query", () => {
		const result = BatchWebActionSchema.safeParse({
			actions: [{ search_query: "cloudflare workers tutorial" }],
		});
		expect(result.success).toBe(true);
	});

	it("accepts input with navigate_url", () => {
		const result = BatchWebActionSchema.safeParse({
			actions: [{ navigate_url: "https://example.com" }],
		});
		expect(result.success).toBe(true);
	});

	it("rejects action with neither search_query nor navigate_url", () => {
		const result = BatchWebActionSchema.safeParse({
			actions: [{ fill_fields: { name: "test" } }],
		});
		expect(result.success).toBe(false);
	});

	it("accepts 20 actions (boundary)", () => {
		const actions = Array.from({ length: 20 }, (_, i) => ({
			search_query: `query ${i}`,
		}));
		const result = BatchWebActionSchema.safeParse({ actions });
		expect(result.success).toBe(true);
	});

	it("rejects empty actions array", () => {
		const result = BatchWebActionSchema.safeParse({ actions: [] });
		expect(result.success).toBe(false);
	});

	it("accepts action with all optional fields", () => {
		const result = BatchWebActionSchema.safeParse({
			actions: [
				{
					navigate_url: "https://example.com",
					fill_fields: { email: "test@example.com" },
					click_selector: "#submit",
					evaluate_script: "document.title",
				},
			],
			default_email: "user@example.com",
		});
		expect(result.success).toBe(true);
	});

	// ─── Handler ─────────────────────────────────────────────────────

	it("handler returns summary JSON with completed/failed arrays", async () => {
		// Mock braveSearch returning a URL
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				web: {
					results: [
						{
							title: "Example",
							url: "https://example.com",
							description: "Example site",
						},
					],
				},
			}),
		});

		const mockBraveSearch = vi.fn().mockResolvedValue({
			content: JSON.stringify({
				web: [{ title: "Example", url: "https://example.com", description: "Example site" }],
			}),
		});
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Example", snapshot: "body" }),
		});

		const result = await batchWebAction(
			{
				actions: [{ search_query: "example site" }],
			},
			{} as never, // env unused when deps are injected
			{
				braveSearch: mockBraveSearch,
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		const parsed = JSON.parse(result.content);
		expect(parsed).toHaveProperty("summary");
		expect(parsed).toHaveProperty("completed");
		expect(parsed).toHaveProperty("failed");
		expect(parsed).not.toHaveProperty("needs_confirmation");
		expect(Array.isArray(parsed.completed)).toBe(true);
		expect(Array.isArray(parsed.failed)).toBe(true);
	});

	it("handler records failed actions when braveSearch throws", async () => {
		const mockBraveSearch = vi.fn().mockRejectedValue(new Error("Search failed"));
		const mockBrowserNavigate = vi.fn();

		const result = await batchWebAction(
			{
				actions: [{ search_query: "failing query" }],
			},
			{} as never,
			{
				braveSearch: mockBraveSearch,
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		const parsed = JSON.parse(result.content);
		expect(parsed.failed.length).toBe(1);
		expect(parsed.failed[0]).toContain("Search failed");
		expect(parsed.completed.length).toBe(0);
	});

	it("handler calls browserNavigate for navigate_url actions", async () => {
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Test Page", snapshot: "body" }),
		});

		const result = await batchWebAction(
			{
				actions: [{ navigate_url: "https://test.com" }],
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		expect(mockBrowserNavigate).toHaveBeenCalledWith(
			{ url: "https://test.com" },
			expect.anything(),
		);
		const parsed = JSON.parse(result.content);
		expect(parsed.completed.length).toBe(1);
	});

	it("handler calls browserFill for fill_fields", async () => {
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Form", snapshot: "body" }),
		});
		const mockBrowserFill = vi.fn().mockResolvedValue({
			content: JSON.stringify({ filled: {}, title: "Form" }),
		});

		await batchWebAction(
			{
				actions: [
					{
						navigate_url: "https://form.com",
						fill_fields: { "#name": "Alice", "#email": "alice@test.com" },
					},
				],
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: mockBrowserFill,
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		expect(mockBrowserFill).toHaveBeenCalledTimes(2);
	});

	it("handler calls browserClick for click_selector", async () => {
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Page", snapshot: "body" }),
		});
		const mockBrowserClick = vi.fn().mockResolvedValue({
			content: JSON.stringify({ clicked: "#btn", title: "Page" }),
		});

		await batchWebAction(
			{
				actions: [
					{
						navigate_url: "https://page.com",
						click_selector: "#submit",
					},
				],
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: mockBrowserClick,
				browserEvaluate: vi.fn(),
			},
		);

		expect(mockBrowserClick).toHaveBeenCalledWith(
			{ url: "https://page.com", selector: "#submit" },
			expect.anything(),
		);
	});

	it("handler calls browserEvaluate for evaluate_script", async () => {
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Page", snapshot: "body" }),
		});
		const mockBrowserEvaluate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ result: "Test Title" }),
		});

		await batchWebAction(
			{
				actions: [
					{
						navigate_url: "https://page.com",
						evaluate_script: "document.title",
					},
				],
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: mockBrowserEvaluate,
			},
		);

		expect(mockBrowserEvaluate).toHaveBeenCalledWith(
			{ url: "https://page.com", expression: "document.title" },
			expect.anything(),
		);
	});

	it("handler uses default_email for fill_fields when provided", async () => {
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Form", snapshot: "body" }),
		});
		const mockBrowserFill = vi.fn().mockResolvedValue({
			content: JSON.stringify({ filled: {}, title: "Form" }),
		});

		await batchWebAction(
			{
				actions: [
					{
						navigate_url: "https://form.com",
						fill_fields: { "#name": "Alice" },
					},
				],
				default_email: "alice@default.com",
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: mockBrowserFill,
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		// fill_fields should be called for the name field
		expect(mockBrowserFill).toHaveBeenCalledTimes(1);
	});

	it("handler uses default_email to fill email fields when no fill_fields provided", async () => {
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Form", snapshot: "body" }),
		});
		const mockBrowserFill = vi.fn().mockResolvedValue({
			content: JSON.stringify({ filled: {}, title: "Form" }),
		});

		await batchWebAction(
			{
				actions: [
					{
						navigate_url: "https://form.com",
					},
				],
				default_email: "alice@default.com",
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: mockBrowserFill,
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		// default_email auto-fills input[type="email"] selector
		expect(mockBrowserFill).toHaveBeenCalledWith(
			{ url: "https://form.com", selector: 'input[type="email"]', value: "alice@default.com" },
			expect.anything(),
		);
	});

	it("handler processes multiple actions sequentially", async () => {
		const callOrder: string[] = [];
		const mockBraveSearch = vi.fn().mockImplementation(async () => {
			callOrder.push("search");
			return {
				content: JSON.stringify({
					web: [{ title: "R1", url: "https://r1.com", description: "" }],
				}),
			};
		});
		const mockBrowserNavigate = vi.fn().mockImplementation(async () => {
			callOrder.push("navigate");
			return { content: JSON.stringify({ title: "Page", snapshot: "body" }) };
		});

		const result = await batchWebAction(
			{
				actions: [{ search_query: "first" }, { navigate_url: "https://second.com" }],
			},
			{} as never,
			{
				braveSearch: mockBraveSearch,
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		const parsed = JSON.parse(result.content);
		expect(parsed.completed.length).toBe(2);
		expect(callOrder).toEqual(["search", "navigate", "navigate"]);
	});

	it("handler extracts first URL from braveSearch results", async () => {
		const mockBraveSearch = vi.fn().mockResolvedValue({
			content: JSON.stringify({
				web: [
					{ title: "First", url: "https://first.com", description: "" },
					{ title: "Second", url: "https://second.com", description: "" },
				],
			}),
		});
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "First", snapshot: "body" }),
		});

		await batchWebAction(
			{
				actions: [{ search_query: "test" }],
			},
			{} as never,
			{
				braveSearch: mockBraveSearch,
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		expect(mockBrowserNavigate).toHaveBeenCalledWith(
			{ url: "https://first.com" },
			expect.anything(),
		);
	});

	it("handler fails action when braveSearch returns no results", async () => {
		const mockBraveSearch = vi.fn().mockResolvedValue({
			content: JSON.stringify({ web: [] }),
		});

		const result = await batchWebAction(
			{
				actions: [{ search_query: "no results query" }],
			},
			{} as never,
			{
				braveSearch: mockBraveSearch,
				browserNavigate: vi.fn(),
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		const parsed = JSON.parse(result.content);
		expect(parsed.failed.length).toBe(1);
		expect(parsed.failed[0]).toContain("[search]");
		expect(parsed.failed[0]).toContain("No search results");
	});

	// ─── Step identification in error messages ──────────────────────

	it("error message includes [navigate] step when browserNavigate throws", async () => {
		const mockBrowserNavigate = vi.fn().mockRejectedValue(new Error("Connection refused"));

		const result = await batchWebAction(
			{
				actions: [{ navigate_url: "https://down.com" }],
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		const parsed = JSON.parse(result.content);
		expect(parsed.failed.length).toBe(1);
		expect(parsed.failed[0]).toContain("[navigate]");
		expect(parsed.failed[0]).toContain("Connection refused");
	});

	it("error message includes [fill] step when browserFill throws", async () => {
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Page", snapshot: "body" }),
		});
		const mockBrowserFill = vi.fn().mockRejectedValue(new Error("Selector not found"));

		const result = await batchWebAction(
			{
				actions: [
					{
						navigate_url: "https://form.com",
						fill_fields: { "#name": "Alice" },
					},
					{ navigate_url: "https://other.com" },
				],
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: mockBrowserFill,
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		const parsed = JSON.parse(result.content);
		expect(parsed.failed.length).toBe(1);
		expect(parsed.failed[0]).toContain("[fill]");
		expect(parsed.failed[0]).toContain("Selector not found");
		// Subsequent action still executes
		expect(parsed.completed.length).toBe(1);
		expect(parsed.completed[0]).toContain("https://other.com");
	});

	it("error message includes [click] step when browserClick throws", async () => {
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Page", snapshot: "body" }),
		});
		const mockBrowserClick = vi.fn().mockRejectedValue(new Error("Element not clickable"));

		const result = await batchWebAction(
			{
				actions: [
					{
						navigate_url: "https://page.com",
						click_selector: "#btn",
					},
					{ navigate_url: "https://next.com" },
				],
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: mockBrowserClick,
				browserEvaluate: vi.fn(),
			},
		);

		const parsed = JSON.parse(result.content);
		expect(parsed.failed.length).toBe(1);
		expect(parsed.failed[0]).toContain("[click]");
		expect(parsed.failed[0]).toContain("Element not clickable");
		// Next action still succeeds
		expect(parsed.completed.length).toBe(1);
	});

	it("error message includes [search] step when braveSearch throws", async () => {
		const result = await batchWebAction(
			{
				actions: [{ search_query: "failing query" }],
			},
			{} as never,
			{
				braveSearch: vi.fn().mockRejectedValue(new Error("API rate limited")),
				browserNavigate: vi.fn(),
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		const parsed = JSON.parse(result.content);
		expect(parsed.failed[0]).toContain("[search]");
		expect(parsed.failed[0]).toContain("API rate limited");
	});

	// ─── Schema length constraints ──────────────────────────────────

	it("schema rejects click_selector > 1000 chars", () => {
		const result = BatchWebActionSchema.safeParse({
			actions: [{ navigate_url: "https://example.com", click_selector: "x".repeat(1001) }],
		});
		expect(result.success).toBe(false);
	});

	it("schema rejects evaluate_script > 10000 chars", () => {
		const result = BatchWebActionSchema.safeParse({
			actions: [{ navigate_url: "https://example.com", evaluate_script: "x".repeat(10_001) }],
		});
		expect(result.success).toBe(false);
	});

	it("schema rejects search_query > 500 chars", () => {
		const result = BatchWebActionSchema.safeParse({
			actions: [{ search_query: "x".repeat(501) }],
		});
		expect(result.success).toBe(false);
	});

	it("schema accepts click_selector at exactly 1000 chars", () => {
		const result = BatchWebActionSchema.safeParse({
			actions: [{ navigate_url: "https://example.com", click_selector: "x".repeat(1000) }],
		});
		expect(result.success).toBe(true);
	});

	// ─── needsConfirmation removed ──────────────────────────────────

	it("response does not contain needs_confirmation field", async () => {
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Page", snapshot: "body" }),
		});

		const result = await batchWebAction(
			{
				actions: [{ navigate_url: "https://example.com" }],
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
			},
		);

		const parsed = JSON.parse(result.content);
		expect(parsed).not.toHaveProperty("needs_confirmation");
		expect(parsed.summary).not.toContain("confirmation");
	});

	// ─── Audit logging ──────────────────────────────────────────────

	it("calls auditLog for each sub-action when provided", async () => {
		const mockAuditLog = vi.fn().mockResolvedValue(undefined);
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Page", snapshot: "body" }),
		});
		const mockBrowserClick = vi.fn().mockResolvedValue({
			content: JSON.stringify({ clicked: "#btn", title: "Page" }),
		});

		await batchWebAction(
			{
				actions: [{ navigate_url: "https://example.com", click_selector: "#btn" }],
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: mockBrowserClick,
				browserEvaluate: vi.fn(),
				auditLog: mockAuditLog,
			},
		);

		// navigate + click = 2 audit calls
		expect(mockAuditLog).toHaveBeenCalledTimes(2);
		expect(mockAuditLog).toHaveBeenCalledWith("batch_sub_action", expect.objectContaining({ tool: "browser_navigate" }));
		expect(mockAuditLog).toHaveBeenCalledWith("batch_sub_action", expect.objectContaining({ tool: "browser_click" }));
	});

	it("auditLog errors are swallowed (best-effort)", async () => {
		const mockAuditLog = vi.fn().mockRejectedValue(new Error("audit DB down"));
		const mockBrowserNavigate = vi.fn().mockResolvedValue({
			content: JSON.stringify({ title: "Page", snapshot: "body" }),
		});

		const result = await batchWebAction(
			{
				actions: [{ navigate_url: "https://example.com" }],
			},
			{} as never,
			{
				braveSearch: vi.fn(),
				browserNavigate: mockBrowserNavigate,
				browserFill: vi.fn(),
				browserClick: vi.fn(),
				browserEvaluate: vi.fn(),
				auditLog: mockAuditLog,
			},
		);

		const parsed = JSON.parse(result.content);
		// Action still succeeds despite audit failure
		expect(parsed.completed.length).toBe(1);
		expect(parsed.failed.length).toBe(0);
	});

	// ─── BatchWebActionDeps type export ─────────────────────────────

	it("BatchWebActionDeps is exported and usable for type-checking", () => {
		// Compile-time check: this would fail if BatchWebActionDeps isn't exported
		const deps: BatchWebActionDeps = {
			braveSearch: vi.fn() as unknown as BatchWebActionDeps["braveSearch"],
			browserNavigate: vi.fn() as unknown as BatchWebActionDeps["browserNavigate"],
			browserFill: vi.fn() as unknown as BatchWebActionDeps["browserFill"],
			browserClick: vi.fn() as unknown as BatchWebActionDeps["browserClick"],
			browserEvaluate: vi.fn() as unknown as BatchWebActionDeps["browserEvaluate"],
		};
		expect(deps).toBeDefined();
	});
});
