import { describe, expect, it, vi } from "vitest";
import {
	KV_CACHE_MIN_LENGTH,
	type SummarizerDeps,
	TOOL_SUFFIXES,
	maybeSummarize,
} from "../../src/services/tool-summarizer";
import { GEMINI_SUMMARIZATION_MODEL } from "../../src/routing/gemini-models";
import { SUMMARIZE_MAX_OUTPUT_CHARS, SUMMARIZE_THRESHOLD_CHARS } from "../../src/session/types";
import { registerAllTools } from "../../src/tools/register-all";
import { TOOL_REGISTRY } from "../../src/tools/registry";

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
		expect(url).toContain(GEMINI_SUMMARIZATION_MODEL);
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

	// Unknown tool name: gets base system prompt only (no suffix)
	it("uses only base system prompt for unknown tool name", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const fetchLlm = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "summary" }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		await maybeSummarize("unknown_tool_xyz", long, makeDeps({ fetchLlm }));

		const [, init] = fetchLlm.mock.calls[0] as [string, RequestInit];
		const body = JSON.parse(init.body as string);
		const systemText: string = body.systemInstruction.parts[0].text;
		// Should be exactly the base prompt with no suffix appended
		expect(systemText).toBe(
			"You are a tool-result summarizer for an AI agent. Compress the following tool output, preserving only information the agent needs to reason and act. Be concise.",
		);
		expect(systemText).not.toContain("\n\n");
	});

	// KV cache validation: empty string treated as cache miss
	it("treats empty string cached in KV as cache miss", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const kvGet = vi.fn().mockResolvedValue("");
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

	// KV cache validation: short string (< KV_CACHE_MIN_LENGTH) treated as cache miss
	it("treats short cached string as cache miss", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const shortCached = chars(KV_CACHE_MIN_LENGTH - 1, "a");
		const kvGet = vi.fn().mockResolvedValue(shortCached);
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

	// Credential leak: outer catch sanitizes API key from error messages
	it("sanitizes API key from error messages in outer catch", async () => {
		const long = chars(SUMMARIZE_THRESHOLD_CHARS + 1);
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		// fetchLlm throws with a URL containing the key
		const fetchLlm = vi.fn().mockRejectedValue(
			new Error("fetch failed: https://gateway.example.com/v1beta/models/gemini:generateContent?key=super-secret-key-12345"),
		);

		const result = await maybeSummarize("brave_search", long, makeDeps({ fetchLlm }));

		// Graceful degradation: returns original
		expect(result).toBe(long);

		// The logged warning must NOT contain the actual key
		expect(warnSpy).toHaveBeenCalledTimes(1);
		const loggedMessage = warnSpy.mock.calls[0]?.[0] as string;
		expect(loggedMessage).not.toContain("super-secret-key-12345");
		expect(loggedMessage).toContain("?key=REDACTED");

		warnSpy.mockRestore();
	});
});

// ---------------------------------------------------------------------------
// Drift test: TOOL_SUFFIXES keys must map to registered tools
// ---------------------------------------------------------------------------

describe("Tool Summarizer — TOOL_SUFFIXES drift detection", () => {
	it("every TOOL_SUFFIXES key corresponds to a registered tool with summarizable: true", () => {
		// Populate the registry
		registerAllTools();

		const suffixKeys = Object.keys(TOOL_SUFFIXES);
		expect(suffixKeys.length).toBeGreaterThan(0);

		const missingTools: string[] = [];
		const notSummarizable: string[] = [];

		for (const key of suffixKeys) {
			const tool = TOOL_REGISTRY.get(key);
			if (!tool) {
				missingTools.push(key);
			} else if (!tool.summarizable) {
				notSummarizable.push(key);
			}
		}

		if (missingTools.length > 0) {
			throw new Error(
				`TOOL_SUFFIXES contains keys not found in TOOL_REGISTRY: ${missingTools.join(", ")}. ` +
					"Either rename the key to match the registered tool name or remove it.",
			);
		}

		if (notSummarizable.length > 0) {
			throw new Error(
				`TOOL_SUFFIXES contains keys for tools without summarizable: true: ${notSummarizable.join(", ")}. ` +
					"Set summarizable: true on these tools in their definition files.",
			);
		}
	});
});
