import { beforeEach, describe, expect, it, vi } from "vitest";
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
		expect(parsed).toHaveProperty("needs_confirmation");
		expect(Array.isArray(parsed.completed)).toBe(true);
		expect(Array.isArray(parsed.failed)).toBe(true);
		expect(Array.isArray(parsed.needs_confirmation)).toBe(true);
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
		expect(parsed.failed[0]).toContain("No search results");
	});
});
