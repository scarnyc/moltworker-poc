import { z } from "zod";
import { validateBrowserUrl } from "../security/network-policy";
import type { Env } from "../types";

/** Maximum output size for browser tool results (256KB, within the MCP 512KB cap). */
const MAX_OUTPUT_BYTES = 256 * 1024;

type BrowserEnv = Pick<Env, "BROWSER" | "R2_SESSIONS">;

/**
 * Launch a browser, execute a callback, and close it. Ephemeral per call.
 * Uses @cloudflare/playwright's `launch()` to get a Browser Rendering session.
 */
async function withBrowser<T>(
	env: BrowserEnv,
	fn: (browser: { newPage: () => Promise<BrowserPage> }) => Promise<T>,
): Promise<T> {
	let browser: { newPage: () => Promise<BrowserPage>; close: () => Promise<void> };
	try {
		// Dynamic import to avoid bundling issues when BROWSER binding is not present
		const playwright = await import("@cloudflare/playwright");
		// @cloudflare/playwright's Browser.screenshot() returns Buffer, but our BrowserPage
		// interface uses ArrayBuffer. The cast is safe — Buffer extends Uint8Array.
		browser = (await playwright.launch(env.BROWSER)) as unknown as typeof browser;
	} catch (launchErr) {
		const msg = launchErr instanceof Error ? launchErr.message : "unknown";
		throw new Error(
			`Browser Rendering unavailable (launch failed: ${msg}). Check BROWSER binding.`,
		);
	}
	try {
		return await fn(browser);
	} finally {
		try {
			await browser.close();
		} catch {
			/* browser already closed or disconnected */
		}
	}
}

/** Minimal page interface for type safety without importing full Playwright types. */
interface BrowserPage {
	goto(url: string, options?: { waitUntil?: string }): Promise<unknown>;
	title(): Promise<string>;
	screenshot(options?: {
		type?: string;
		quality?: number;
	}): Promise<ArrayBuffer>;
	evaluate(fn: string | (() => unknown)): Promise<unknown>;
	click(selector: string): Promise<void>;
	fill(selector: string, value: string): Promise<void>;
	selectOption(selector: string, value: string | string[]): Promise<string[]>;
	locator(selector: string): {
		ariaSnapshot(): Promise<string>;
	};
	close(): Promise<void>;
}

/** Truncate content to stay within output size limit. */
function truncateOutput(content: string): string {
	const encoder = new TextEncoder();
	if (encoder.encode(content).byteLength <= MAX_OUTPUT_BYTES) {
		return content;
	}
	// Binary search for the right character count
	let low = 0;
	let high = content.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (encoder.encode(content.slice(0, mid)).byteLength <= MAX_OUTPUT_BYTES - 30) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}
	return `${content.slice(0, low)}... [TRUNCATED]`;
}

// ─── browser_navigate ─────────────────────────────────────────────────

export const BrowserNavigateSchema = z.object({
	url: z.string().url("Must be a valid URL"),
});

export async function browserNavigate(
	args: z.infer<typeof BrowserNavigateSchema>,
	env: BrowserEnv,
): Promise<{ content: string }> {
	const input = BrowserNavigateSchema.parse(args);
	validateBrowserUrl(input.url);

	const result = await withBrowser(env, async (browser) => {
		const page = (await browser.newPage()) as unknown as BrowserPage;
		try {
			await page.goto(input.url, { waitUntil: "domcontentloaded" });
			const title = await page.title();
			const ariaSnapshot = await page.locator("body").ariaSnapshot();
			return { title, ariaSnapshot };
		} finally {
			await page.close();
		}
	});

	const output = truncateOutput(
		JSON.stringify({ title: result.title, snapshot: result.ariaSnapshot }),
	);
	return { content: output };
}

export const browserNavigateTool = {
	name: "browser_navigate",
	description: "Navigate to URL and return page title + accessibility snapshot",
	inputSchema: BrowserNavigateSchema,
	requiresHitl: false as const,
	summarizable: true as const,
	handler: browserNavigate,
};

// ─── browser_snapshot ─────────────────────────────────────────────────

export const BrowserSnapshotSchema = z.object({
	url: z.string().url("Must be a valid URL"),
});

export async function browserSnapshot(
	args: z.infer<typeof BrowserSnapshotSchema>,
	env: BrowserEnv,
): Promise<{ content: string }> {
	const input = BrowserSnapshotSchema.parse(args);
	validateBrowserUrl(input.url);

	const ariaSnapshot = await withBrowser(env, async (browser) => {
		const page = (await browser.newPage()) as unknown as BrowserPage;
		try {
			await page.goto(input.url, { waitUntil: "domcontentloaded" });
			return await page.locator("body").ariaSnapshot();
		} finally {
			await page.close();
		}
	});

	return { content: truncateOutput(ariaSnapshot) };
}

export const browserSnapshotTool = {
	name: "browser_snapshot",
	description: "Navigate to URL and capture accessibility tree of the page",
	inputSchema: BrowserSnapshotSchema,
	requiresHitl: false as const,
	summarizable: true as const,
	handler: browserSnapshot,
};

// ─── browser_click ────────────────────────────────────────────────────

export const BrowserClickSchema = z.object({
	url: z.string().url("Must be a valid URL"),
	selector: z.string().min(1, "CSS selector is required"),
});

export async function browserClick(
	args: z.infer<typeof BrowserClickSchema>,
	env: BrowserEnv,
): Promise<{ content: string }> {
	const input = BrowserClickSchema.parse(args);
	validateBrowserUrl(input.url);

	const result = await withBrowser(env, async (browser) => {
		const page = (await browser.newPage()) as unknown as BrowserPage;
		try {
			await page.goto(input.url, { waitUntil: "domcontentloaded" });
			await page.click(input.selector);
			const title = await page.title();
			const ariaSnapshot = await page.locator("body").ariaSnapshot();
			return { title, ariaSnapshot };
		} finally {
			await page.close();
		}
	});

	return {
		content: truncateOutput(
			JSON.stringify({
				clicked: input.selector,
				title: result.title,
				snapshot: result.ariaSnapshot,
			}),
		),
	};
}

export const browserClickTool = {
	name: "browser_click",
	description: "Navigate to URL, click an element by CSS selector, and return updated page state",
	inputSchema: BrowserClickSchema,
	requiresHitl: false as const,
	handler: browserClick,
};

// ─── browser_fill ─────────────────────────────────────────────────────

export const BrowserFillSchema = z.object({
	url: z.string().url("Must be a valid URL"),
	selector: z.string().min(1, "CSS selector is required"),
	value: z.string(),
});

export async function browserFill(
	args: z.infer<typeof BrowserFillSchema>,
	env: BrowserEnv,
): Promise<{ content: string }> {
	const input = BrowserFillSchema.parse(args);
	validateBrowserUrl(input.url);

	const result = await withBrowser(env, async (browser) => {
		const page = (await browser.newPage()) as unknown as BrowserPage;
		try {
			await page.goto(input.url, { waitUntil: "domcontentloaded" });
			await page.fill(input.selector, input.value);
			const title = await page.title();
			return { title };
		} finally {
			await page.close();
		}
	});

	return {
		content: JSON.stringify({
			filled: { selector: input.selector, value: input.value },
			title: result.title,
		}),
	};
}

export const browserFillTool = {
	name: "browser_fill",
	description: "Navigate to URL and fill an input field by CSS selector",
	inputSchema: BrowserFillSchema,
	requiresHitl: false as const,
	handler: browserFill,
};

// ─── browser_select ───────────────────────────────────────────────────

export const BrowserSelectSchema = z.object({
	url: z.string().url("Must be a valid URL"),
	selector: z.string().min(1, "CSS selector is required"),
	value: z.string().min(1, "Option value is required"),
});

export async function browserSelect(
	args: z.infer<typeof BrowserSelectSchema>,
	env: BrowserEnv,
): Promise<{ content: string }> {
	const input = BrowserSelectSchema.parse(args);
	validateBrowserUrl(input.url);

	const result = await withBrowser(env, async (browser) => {
		const page = (await browser.newPage()) as unknown as BrowserPage;
		try {
			await page.goto(input.url, { waitUntil: "domcontentloaded" });
			const selected = await page.selectOption(input.selector, input.value);
			const title = await page.title();
			return { title, selected };
		} finally {
			await page.close();
		}
	});

	return {
		content: JSON.stringify({
			selected: {
				selector: input.selector,
				values: result.selected,
			},
			title: result.title,
		}),
	};
}

export const browserSelectTool = {
	name: "browser_select",
	description: "Navigate to URL and select a dropdown option by CSS selector",
	inputSchema: BrowserSelectSchema,
	requiresHitl: false as const,
	handler: browserSelect,
};

// ─── browser_screenshot ───────────────────────────────────────────────

export const BrowserScreenshotSchema = z.object({
	url: z.string().url("Must be a valid URL"),
});

export async function browserScreenshot(
	args: z.infer<typeof BrowserScreenshotSchema>,
	env: BrowserEnv,
): Promise<{ content: string }> {
	const input = BrowserScreenshotSchema.parse(args);
	validateBrowserUrl(input.url);

	const r2Key = await withBrowser(env, async (browser) => {
		const page = (await browser.newPage()) as unknown as BrowserPage;
		try {
			await page.goto(input.url, { waitUntil: "domcontentloaded" });
			const buffer = await page.screenshot({ type: "jpeg", quality: 80 });
			const key = `screenshots/${crypto.randomUUID()}.jpg`;
			await env.R2_SESSIONS.put(key, buffer, {
				httpMetadata: { contentType: "image/jpeg" },
			});
			return key;
		} finally {
			await page.close();
		}
	});

	return {
		content: JSON.stringify({ r2Key, message: "Screenshot uploaded to R2" }),
	};
}

export const browserScreenshotTool = {
	name: "browser_screenshot",
	description: "Navigate to URL, capture a JPEG screenshot, upload to R2, and return the R2 key",
	inputSchema: BrowserScreenshotSchema,
	requiresHitl: false as const,
	handler: browserScreenshot,
};

// ─── browser_evaluate ─────────────────────────────────────────────────

export const BrowserEvaluateSchema = z.object({
	url: z.string().url("Must be a valid URL"),
	expression: z.string().min(1, "JavaScript expression is required"),
});

export async function browserEvaluate(
	args: z.infer<typeof BrowserEvaluateSchema>,
	env: BrowserEnv,
): Promise<{ content: string }> {
	const input = BrowserEvaluateSchema.parse(args);
	validateBrowserUrl(input.url);

	const result = await withBrowser(env, async (browser) => {
		const page = (await browser.newPage()) as unknown as BrowserPage;
		try {
			await page.goto(input.url, { waitUntil: "domcontentloaded" });
			return await page.evaluate(input.expression);
		} finally {
			await page.close();
		}
	});

	const output = truncateOutput(JSON.stringify({ result }));
	return { content: output };
}

export const browserEvaluateTool = {
	name: "browser_evaluate",
	description: "Navigate to URL and evaluate a JavaScript expression, returning the result",
	inputSchema: BrowserEvaluateSchema,
	requiresHitl: false as const,
	summarizable: true as const,
	handler: browserEvaluate,
};
