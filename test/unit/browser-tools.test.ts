import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TOOL_POLICY, evaluateToolPolicy } from "../../src/security/tool-policy";
import {
	browserClick,
	browserEvaluate,
	browserFill,
	browserNavigate,
	browserScreenshot,
	browserSelect,
	browserSnapshot,
} from "../../src/tools/browser";

// ─── Mock setup ───────────────────────────────────────────────────────
// Mock @cloudflare/playwright since miniflare doesn't provide Browser Rendering.

const mockPage = {
	goto: vi.fn().mockResolvedValue(undefined),
	title: vi.fn().mockResolvedValue("Test Page Title"),
	screenshot: vi.fn().mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
	evaluate: vi.fn().mockResolvedValue({ result: 42 }),
	click: vi.fn().mockResolvedValue(undefined),
	fill: vi.fn().mockResolvedValue(undefined),
	selectOption: vi.fn().mockResolvedValue(["option1"]),
	locator: vi.fn().mockReturnValue({
		ariaSnapshot: vi.fn().mockResolvedValue("- document:\n  - heading: Test Page Title"),
	}),
	close: vi.fn().mockResolvedValue(undefined),
};

const mockBrowser = {
	newPage: vi.fn().mockResolvedValue(mockPage),
	close: vi.fn().mockResolvedValue(undefined),
};

vi.mock("@cloudflare/playwright", () => ({
	launch: vi.fn().mockResolvedValue(mockBrowser),
}));

const mockR2Put = vi.fn().mockResolvedValue(undefined);

function createMockEnv() {
	return {
		BROWSER: {} as unknown,
		R2_SESSIONS: {
			put: mockR2Put,
			get: vi.fn(),
			delete: vi.fn(),
			list: vi.fn(),
			head: vi.fn(),
		},
	} as unknown as Parameters<typeof browserNavigate>[1];
}

describe("Browser Tools", () => {
	let mockEnv: ReturnType<typeof createMockEnv>;

	beforeEach(() => {
		vi.clearAllMocks();
		mockEnv = createMockEnv();
		mockPage.title.mockResolvedValue("Test Page Title");
		mockPage.locator.mockReturnValue({
			ariaSnapshot: vi.fn().mockResolvedValue("- document:\n  - heading: Test Page Title"),
		});
		mockPage.screenshot.mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
		mockPage.evaluate.mockResolvedValue({ result: 42 });
		mockPage.selectOption.mockResolvedValue(["option1"]);
	});

	// ─── browser_navigate ─────────────────────────────────────────────

	describe("browser_navigate", () => {
		it("navigates to URL and returns title + snapshot", async () => {
			const result = await browserNavigate({ url: "https://example.com" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.title).toBe("Test Page Title");
			expect(parsed.snapshot).toContain("document");
		});

		it("calls page.goto with the provided URL", async () => {
			await browserNavigate({ url: "https://example.com/path" }, mockEnv);
			expect(mockPage.goto).toHaveBeenCalledWith("https://example.com/path", {
				waitUntil: "domcontentloaded",
			});
		});

		it("closes the page and browser after navigation", async () => {
			await browserNavigate({ url: "https://example.com" }, mockEnv);
			expect(mockPage.close).toHaveBeenCalled();
			expect(mockBrowser.close).toHaveBeenCalled();
		});

		it("rejects invalid URLs", async () => {
			await expect(browserNavigate({ url: "not-a-url" }, mockEnv)).rejects.toThrow();
		});

		it("rejects empty URL", async () => {
			await expect(browserNavigate({ url: "" }, mockEnv)).rejects.toThrow();
		});

		it("blocks localhost via SSRF guard", async () => {
			await expect(browserNavigate({ url: "https://localhost/admin" }, mockEnv)).rejects.toThrow();
		});

		it("blocks private IPs via SSRF guard", async () => {
			await expect(browserNavigate({ url: "https://10.0.0.1/secret" }, mockEnv)).rejects.toThrow();
		});

		it("blocks 192.168.x.x via SSRF guard", async () => {
			await expect(browserNavigate({ url: "https://192.168.1.1" }, mockEnv)).rejects.toThrow();
		});

		it("blocks 127.0.0.1 via SSRF guard", async () => {
			await expect(browserNavigate({ url: "https://127.0.0.1:8080" }, mockEnv)).rejects.toThrow();
		});

		it("blocks metadata endpoint via SSRF guard", async () => {
			await expect(
				browserNavigate({ url: "https://metadata.google.internal/computeMetadata/v1/" }, mockEnv),
			).rejects.toThrow();
		});

		it("returns content as a JSON string", async () => {
			const result = await browserNavigate({ url: "https://example.com" }, mockEnv);
			expect(() => JSON.parse(result.content)).not.toThrow();
		});

		it("closes browser even on navigation error", async () => {
			mockPage.goto.mockRejectedValueOnce(new Error("Navigation failed"));
			await expect(browserNavigate({ url: "https://example.com" }, mockEnv)).rejects.toThrow(
				"Navigation failed",
			);
			expect(mockBrowser.close).toHaveBeenCalled();
		});
	});

	// ─── browser_snapshot ─────────────────────────────────────────────

	describe("browser_snapshot", () => {
		it("returns accessibility tree snapshot", async () => {
			const result = await browserSnapshot({ url: "https://example.com" }, mockEnv);
			expect(result.content).toContain("document");
			expect(result.content).toContain("heading");
		});

		it("calls page.locator('body').ariaSnapshot()", async () => {
			await browserSnapshot({ url: "https://example.com" }, mockEnv);
			expect(mockPage.locator).toHaveBeenCalledWith("body");
		});

		it("blocks private IP via SSRF guard", async () => {
			await expect(browserSnapshot({ url: "https://10.0.0.1" }, mockEnv)).rejects.toThrow();
		});

		it("rejects invalid URL", async () => {
			await expect(browserSnapshot({ url: "ftp://example.com" }, mockEnv)).rejects.toThrow();
		});

		it("closes browser after snapshot", async () => {
			await browserSnapshot({ url: "https://example.com" }, mockEnv);
			expect(mockPage.close).toHaveBeenCalled();
			expect(mockBrowser.close).toHaveBeenCalled();
		});
	});

	// ─── browser_click ────────────────────────────────────────────────

	describe("browser_click", () => {
		it("clicks element and returns updated page state", async () => {
			const result = await browserClick({ url: "https://example.com", selector: "#btn" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.clicked).toBe("#btn");
			expect(parsed.title).toBe("Test Page Title");
			expect(parsed.snapshot).toContain("document");
		});

		it("calls page.click with the selector", async () => {
			await browserClick({ url: "https://example.com", selector: ".submit" }, mockEnv);
			expect(mockPage.click).toHaveBeenCalledWith(".submit");
		});

		it("rejects empty selector", async () => {
			await expect(
				browserClick({ url: "https://example.com", selector: "" }, mockEnv),
			).rejects.toThrow();
		});

		it("blocks SSRF on private IPs", async () => {
			await expect(
				browserClick({ url: "https://172.16.0.1", selector: "#btn" }, mockEnv),
			).rejects.toThrow();
		});

		it("closes browser even on click error", async () => {
			mockPage.click.mockRejectedValueOnce(new Error("Element not found"));
			await expect(
				browserClick({ url: "https://example.com", selector: "#missing" }, mockEnv),
			).rejects.toThrow("Element not found");
			expect(mockBrowser.close).toHaveBeenCalled();
		});
	});

	// ─── browser_fill ─────────────────────────────────────────────────

	describe("browser_fill", () => {
		it("fills input and returns confirmation", async () => {
			const result = await browserFill(
				{
					url: "https://example.com",
					selector: "#email",
					value: "test@example.com",
				},
				mockEnv,
			);
			const parsed = JSON.parse(result.content);
			expect(parsed.filled.selector).toBe("#email");
			expect(parsed.filled.value).toBe("test@example.com");
		});

		it("calls page.fill with correct args", async () => {
			await browserFill(
				{
					url: "https://example.com",
					selector: "#name",
					value: "Alice",
				},
				mockEnv,
			);
			expect(mockPage.fill).toHaveBeenCalledWith("#name", "Alice");
		});

		it("rejects empty selector", async () => {
			await expect(
				browserFill({ url: "https://example.com", selector: "", value: "test" }, mockEnv),
			).rejects.toThrow();
		});

		it("accepts empty value (clearing a field)", async () => {
			const result = await browserFill(
				{ url: "https://example.com", selector: "#field", value: "" },
				mockEnv,
			);
			expect(result.content).toBeTruthy();
		});

		it("blocks SSRF", async () => {
			await expect(
				browserFill(
					{
						url: "https://127.0.0.1",
						selector: "#field",
						value: "val",
					},
					mockEnv,
				),
			).rejects.toThrow();
		});
	});

	// ─── browser_select ───────────────────────────────────────────────

	describe("browser_select", () => {
		it("selects option and returns result", async () => {
			const result = await browserSelect(
				{
					url: "https://example.com",
					selector: "#dropdown",
					value: "option1",
				},
				mockEnv,
			);
			const parsed = JSON.parse(result.content);
			expect(parsed.selected.selector).toBe("#dropdown");
			expect(parsed.selected.values).toEqual(["option1"]);
		});

		it("calls page.selectOption with correct args", async () => {
			await browserSelect(
				{
					url: "https://example.com",
					selector: "select.country",
					value: "US",
				},
				mockEnv,
			);
			expect(mockPage.selectOption).toHaveBeenCalledWith("select.country", "US");
		});

		it("rejects empty value", async () => {
			await expect(
				browserSelect({ url: "https://example.com", selector: "#dd", value: "" }, mockEnv),
			).rejects.toThrow();
		});
	});

	// ─── browser_screenshot ───────────────────────────────────────────

	describe("browser_screenshot", () => {
		it("captures screenshot and uploads to R2", async () => {
			const result = await browserScreenshot({ url: "https://example.com" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.r2Key).toMatch(/^screenshots\/.*\.jpg$/);
			expect(parsed.message).toContain("R2");
		});

		it("calls page.screenshot with JPEG quality 80", async () => {
			await browserScreenshot({ url: "https://example.com" }, mockEnv);
			expect(mockPage.screenshot).toHaveBeenCalledWith({
				type: "jpeg",
				quality: 80,
			});
		});

		it("uploads to R2_SESSIONS with correct content type", async () => {
			await browserScreenshot({ url: "https://example.com" }, mockEnv);
			expect(mockR2Put).toHaveBeenCalledWith(
				expect.stringMatching(/^screenshots\/.*\.jpg$/),
				expect.anything(),
				{ httpMetadata: { contentType: "image/jpeg" } },
			);
		});

		it("R2 key starts with screenshots/", async () => {
			const result = await browserScreenshot({ url: "https://example.com" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.r2Key.startsWith("screenshots/")).toBe(true);
		});

		it("R2 key ends with .jpg", async () => {
			const result = await browserScreenshot({ url: "https://example.com" }, mockEnv);
			const parsed = JSON.parse(result.content);
			expect(parsed.r2Key.endsWith(".jpg")).toBe(true);
		});

		it("blocks SSRF on private IPs", async () => {
			await expect(
				browserScreenshot({ url: "https://192.168.1.1/admin" }, mockEnv),
			).rejects.toThrow();
		});

		it("blocks localhost", async () => {
			await expect(browserScreenshot({ url: "https://localhost:3000" }, mockEnv)).rejects.toThrow();
		});

		it("rejects invalid URL", async () => {
			await expect(browserScreenshot({ url: "bad-url" }, mockEnv)).rejects.toThrow();
		});

		it("closes browser even on screenshot error", async () => {
			mockPage.screenshot.mockRejectedValueOnce(new Error("Screenshot failed"));
			await expect(browserScreenshot({ url: "https://example.com" }, mockEnv)).rejects.toThrow(
				"Screenshot failed",
			);
			expect(mockBrowser.close).toHaveBeenCalled();
		});

		it("generates unique R2 keys per call", async () => {
			const result1 = await browserScreenshot({ url: "https://example.com" }, mockEnv);
			const result2 = await browserScreenshot({ url: "https://example.com" }, mockEnv);
			const key1 = JSON.parse(result1.content).r2Key;
			const key2 = JSON.parse(result2.content).r2Key;
			expect(key1).not.toBe(key2);
		});
	});

	// ─── browser_evaluate ─────────────────────────────────────────────

	describe("browser_evaluate", () => {
		it("evaluates JS expression and returns result", async () => {
			const result = await browserEvaluate(
				{
					url: "https://example.com",
					expression: "document.title",
				},
				mockEnv,
			);
			const parsed = JSON.parse(result.content);
			expect(parsed.result).toEqual({ result: 42 });
		});

		it("calls page.evaluate with the expression", async () => {
			await browserEvaluate(
				{
					url: "https://example.com",
					expression: "1 + 1",
				},
				mockEnv,
			);
			expect(mockPage.evaluate).toHaveBeenCalledWith("1 + 1");
		});

		it("rejects empty expression", async () => {
			await expect(
				browserEvaluate({ url: "https://example.com", expression: "" }, mockEnv),
			).rejects.toThrow();
		});

		it("blocks SSRF on private IPs", async () => {
			await expect(
				browserEvaluate({ url: "https://10.0.0.1", expression: "1+1" }, mockEnv),
			).rejects.toThrow();
		});

		it("returns JSON content string", async () => {
			mockPage.evaluate.mockResolvedValueOnce("hello");
			const result = await browserEvaluate(
				{
					url: "https://example.com",
					expression: "'hello'",
				},
				mockEnv,
			);
			const parsed = JSON.parse(result.content);
			expect(parsed.result).toBe("hello");
		});
	});

	// ─── SSRF tests (cross-tool) ─────────────────────────────────────

	describe("SSRF protection", () => {
		const ssrfUrls = [
			"https://localhost/admin",
			"https://127.0.0.1/secret",
			"https://10.0.0.1/internal",
			"https://192.168.1.1/router",
			"https://169.254.169.254/metadata",
			"https://metadata.google.internal/computeMetadata/v1/",
		];

		for (const ssrfUrl of ssrfUrls) {
			it(`browser_navigate blocks ${ssrfUrl}`, async () => {
				await expect(browserNavigate({ url: ssrfUrl }, mockEnv)).rejects.toThrow();
			});
		}

		it("blocks HTTP (non-HTTPS) URLs", async () => {
			await expect(browserNavigate({ url: "http://example.com" }, mockEnv)).rejects.toThrow();
		});

		it("blocks exfiltration domain (webhook.site)", async () => {
			await expect(
				browserNavigate({ url: "https://webhook.site/abc-123" }, mockEnv),
			).rejects.toThrow(/denied/i);
		});
	});

	// ─── Tool policy tests ────────────────────────────────────────────

	describe("Tool policy entries", () => {
		it("browser_navigate has allow policy", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "https://example.com",
				}),
			).toBe("allow");
		});

		it("browser_snapshot has allow policy", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_snapshot", {
					url: "https://example.com",
				}),
			).toBe("allow");
		});

		it("browser_click has allow policy", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_click", {
					url: "https://example.com",
					selector: "#btn",
				}),
			).toBe("allow");
		});

		it("browser_fill has allow policy", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_fill", {
					url: "https://example.com",
					selector: "#input",
					value: "test",
				}),
			).toBe("allow");
		});

		it("browser_select has allow policy", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_select", {
					url: "https://example.com",
					selector: "#dd",
					value: "opt",
				}),
			).toBe("allow");
		});

		it("browser_screenshot has allow policy", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_screenshot", {
					url: "https://example.com",
				}),
			).toBe("allow");
		});

		it("browser_evaluate has allow policy", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_evaluate", {
					url: "https://example.com",
					expression: "1+1",
				}),
			).toBe("allow");
		});

		it("all browser tools have web-browse OWASP category", () => {
			const browserTools = [
				"browser_navigate",
				"browser_snapshot",
				"browser_click",
				"browser_fill",
				"browser_select",
				"browser_screenshot",
				"browser_evaluate",
			];
			for (const tool of browserTools) {
				expect(DEFAULT_TOOL_POLICY[tool]?.owaspCategory).toBe("web-browse");
			}
		});

		it("browser_navigate denies localhost via conditional rule", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "https://localhost/admin",
				}),
			).toBe("deny");
		});

		it("browser_navigate denies 127.x.x.x via conditional rule", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "https://127.0.0.1:8080/api",
				}),
			).toBe("deny");
		});

		it("browser_navigate denies 10.x.x.x via conditional rule", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "https://10.0.0.1/internal",
				}),
			).toBe("deny");
		});

		it("browser_navigate denies 192.168.x.x via conditional rule", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "https://192.168.1.1/admin",
				}),
			).toBe("deny");
		});

		it("browser_navigate denies metadata.google.internal via conditional rule", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "https://metadata.google.internal/computeMetadata/v1/",
				}),
			).toBe("deny");
		});

		it("browser tools have conditional SSRF rules", () => {
			const browserTools = [
				"browser_navigate",
				"browser_snapshot",
				"browser_click",
				"browser_fill",
				"browser_select",
				"browser_screenshot",
				"browser_evaluate",
			];
			for (const tool of browserTools) {
				const entry = DEFAULT_TOOL_POLICY[tool];
				expect(entry?.conditionalRules).toBeDefined();
				expect(entry?.conditionalRules?.length).toBeGreaterThanOrEqual(5);
			}
		});

		it("total tool policy count is 53", () => {
			expect(Object.keys(DEFAULT_TOOL_POLICY).length).toBe(53);
		});
	});

	// ─── Output truncation ────────────────────────────────────────────

	describe("output truncation", () => {
		it("truncates very large accessibility snapshots", async () => {
			const hugeSnapshot = "a".repeat(300_000);
			mockPage.locator.mockReturnValue({
				ariaSnapshot: vi.fn().mockResolvedValue(hugeSnapshot),
			});

			const result = await browserSnapshot({ url: "https://example.com" }, mockEnv);
			// Should be truncated to ~256KB
			const bytes = new TextEncoder().encode(result.content).byteLength;
			expect(bytes).toBeLessThanOrEqual(256 * 1024 + 50); // +50 for truncation notice
		});
	});
});
