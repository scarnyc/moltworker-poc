import { describe, expect, it, vi } from "vitest";
import { type SummarizerDeps, maybeSummarize } from "../../src/services/tool-summarizer";
import { SUMMARIZE_MAX_OUTPUT_CHARS, SUMMARIZE_THRESHOLD_CHARS } from "../../src/session/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a string of exactly `n` characters */
function chars(n: number, ch = "x"): string {
	return ch.repeat(n);
}

/** Deterministic SHA-256 hex for a given input (matches crypto.subtle in the module) */
async function sha256(input: string): Promise<string> {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Default deps — no-op KV, successful Gemini */
function makeDeps(overrides: Partial<SummarizerDeps> = {}): SummarizerDeps {
	return {
		kvGet: async () => null,
		kvPut: async () => {},
		fetchLlm: async () =>
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "summarized result" }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		aiGatewayBase: "https://gateway.ai.cloudflare.com/v1/acct/gw",
		googleAiKey: "test-google-key",
		cfAigToken: "test-aig-token",
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Tool Summarizer — maybeSummarize", () => {
	// 1. Returns content unchanged below threshold
	it("returns content unchanged when below SUMMARIZE_THRESHOLD_CHARS", async () => {
		const short = chars(SUMMARIZE_THRESHOLD_CHARS - 1);
		const fetchLlm = vi.fn();

		const result = await maybeSummarize("brave_search", short, makeDeps({ fetchLlm }));

		expect(result).toBe(short);
		expect(fetchLlm).not.toHaveBeenCalled();
	});

	// 2. Calls Gemini when exceeding threshold
	it("calls Gemini when content exceeds threshold", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const fetchLlm = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "summary" }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		const result = await maybeSummarize("brave_search", long, makeDeps({ fetchLlm }));

		expect(result).toBe("summary");
		expect(fetchLlm).toHaveBeenCalledTimes(1);

		// Verify URL shape
		const [url, init] = fetchLlm.mock.calls[0] as [string, RequestInit];
		expect(url).toContain("gemini-2.0-flash-lite");
		expect(url).toContain("key=test-google-key");
		expect(init.method).toBe("POST");

		// Verify cf-aig-authorization header
		const headers = init.headers as Record<string, string>;
		expect(headers["cf-aig-authorization"]).toBe("Bearer test-aig-token");
	});

	// 3. Returns cached summary on KV hit
	it("returns cached summary from KV without calling Gemini", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const hash = await sha256(long);

		const kvGet = vi.fn().mockResolvedValue("cached-summary");
		const fetchLlm = vi.fn();

		const result = await maybeSummarize("brave_search", long, makeDeps({ kvGet, fetchLlm }));

		expect(result).toBe("cached-summary");
		expect(kvGet).toHaveBeenCalledWith(`summary:brave_search:${hash}`);
		expect(fetchLlm).not.toHaveBeenCalled();
	});

	// 4. Writes to KV after successful summarization (key format, TTL)
	it("caches Gemini result in KV with 1h TTL", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const hash = await sha256(long);

		const kvPut = vi.fn().mockResolvedValue(undefined);

		const result = await maybeSummarize("browser_navigate", long, makeDeps({ kvPut }));

		expect(result).toBe("summarized result");
		expect(kvPut).toHaveBeenCalledWith(`summary:browser_navigate:${hash}`, "summarized result", {
			expirationTtl: 3600,
		});
	});

	// 5. Returns original on Gemini API failure
	it("returns original content when Gemini API returns non-200", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const fetchLlm = vi
			.fn()
			.mockResolvedValue(new Response("Internal Server Error", { status: 500 }));

		const result = await maybeSummarize("brave_search", long, makeDeps({ fetchLlm }));

		expect(result).toBe(long);
	});

	// 6. Returns original on empty Gemini response
	it("returns original content when Gemini response has no text", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const fetchLlm = vi
			.fn()
			.mockResolvedValue(
				new Response(JSON.stringify({ candidates: [{ content: { parts: [] } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);

		const result = await maybeSummarize("brave_search", long, makeDeps({ fetchLlm }));

		expect(result).toBe(long);
	});

	// 7. Treats KV read errors as cache miss (non-fatal)
	it("treats KV read error as cache miss and proceeds to Gemini", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const kvGet = vi.fn().mockRejectedValue(new Error("KV timeout"));
		const fetchLlm = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "from-gemini" }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		const result = await maybeSummarize("brave_search", long, makeDeps({ kvGet, fetchLlm }));

		expect(result).toBe("from-gemini");
		expect(fetchLlm).toHaveBeenCalledTimes(1);
	});

	// 8. Uses correct tool suffix for brave_search
	it("uses brave_search-specific prompt suffix", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const fetchLlm = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "summary" }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		await maybeSummarize("brave_search", long, makeDeps({ fetchLlm }));

		const [, init] = fetchLlm.mock.calls[0] as [string, RequestInit];
		const body = JSON.parse(init.body as string);
		const systemText: string = body.systemInstruction.parts[0].text;
		expect(systemText).toContain("title");
		expect(systemText).toContain("URL");
		expect(systemText).toContain("deep_results");
	});

	// 9. Uses correct tool suffix for browser_navigate
	it("uses browser_navigate-specific prompt suffix", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const fetchLlm = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "summary" }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		await maybeSummarize("browser_navigate", long, makeDeps({ fetchLlm }));

		const [, init] = fetchLlm.mock.calls[0] as [string, RequestInit];
		const body = JSON.parse(init.body as string);
		const systemText: string = body.systemInstruction.parts[0].text;
		expect(systemText).toContain("form inputs");
		expect(systemText).toContain("ARIA roles");
	});

	// 10. Caps output at SUMMARIZE_MAX_OUTPUT_CHARS
	it("truncates Gemini output exceeding SUMMARIZE_MAX_OUTPUT_CHARS", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const oversizedSummary = chars(SUMMARIZE_MAX_OUTPUT_CHARS + 500);

		const fetchLlm = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: oversizedSummary }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		const result = await maybeSummarize("brave_search", long, makeDeps({ fetchLlm }));

		expect(result.length).toBeLessThanOrEqual(SUMMARIZE_MAX_OUTPUT_CHARS);
	});

	// Bonus: content exactly at threshold is NOT summarized
	it("does not summarize content at exactly the threshold", async () => {
		const exact = chars(SUMMARIZE_THRESHOLD_CHARS);
		const fetchLlm = vi.fn();

		const result = await maybeSummarize("brave_search", exact, makeDeps({ fetchLlm }));

		expect(result).toBe(exact);
		expect(fetchLlm).not.toHaveBeenCalled();
	});

	// Bonus: KV write failure does not prevent returning the summary
	it("returns summary even if KV write fails", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const kvPut = vi.fn().mockRejectedValue(new Error("KV write timeout"));

		const result = await maybeSummarize("brave_search", long, makeDeps({ kvPut }));

		expect(result).toBe("summarized result");
	});
});
