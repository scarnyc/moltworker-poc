/**
 * Tool Result Summarizer — compresses large tool results before
 * they enter OpenClaw's context window.
 *
 * Uses Gemini Flash Lite via AI Gateway with KV caching (1h TTL).
 * Graceful degradation: on ANY error, returns the original content.
 *
 * Design: docs/superpowers/specs/2026-03-25-context-engineering-plan.md (R9)
 */

import { classifyGeminiError } from "../routing/gemini-errors";
import { GEMINI_SUMMARIZATION_MODEL } from "../routing/gemini-models";
import { SUMMARIZE_MAX_OUTPUT_CHARS, SUMMARIZE_THRESHOLD_CHARS } from "../session/types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SummarizerDeps {
	kvGet: (key: string) => Promise<string | null>;
	kvPut: (key: string, value: string, options?: { expirationTtl: number }) => Promise<void>;
	fetchLlm: (url: string, init: RequestInit) => Promise<Response>;
	aiGatewayBase: string;
	googleAiKey: string;
	cfAigToken: string;
}

/** Shape of Gemini generateContent response (subset we use) */
export interface GeminiGenerateContentResponse {
	candidates?: Array<{
		content?: { parts?: Array<{ text?: string }> };
	}>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MODEL = GEMINI_SUMMARIZATION_MODEL;
const KV_TTL_SECONDS = 3600; // 1 hour
const KV_CACHE_MIN_LENGTH = 10; // Minimum chars for a valid cached summary

const BASE_SYSTEM_PROMPT =
	"You are a tool-result summarizer for an AI agent. Compress the following tool output, preserving only information the agent needs to reason and act. Be concise.";

/**
 * Tool-specific prompt suffixes — each tells the summarizer what to keep
 * and what to discard for a given tool's typical output shape.
 */
const TOOL_SUFFIXES: Record<string, string> = {
	brave_search:
		"Keep: title + URL + 1-sentence description per result. Drop deep_results, extra_snippets, profile metadata.",
	browser_navigate:
		"Keep: form inputs (name, type, placeholder), buttons (text, id), links (text, href), error messages. Drop decorative ARIA roles.",
	browser_snapshot:
		"Keep: form inputs (name, type, placeholder), buttons (text, id), links (text, href), error messages. Drop decorative ARIA roles.",
	browser_evaluate:
		"Keep: return value structure, key data fields. Drop HTML fragments unless they contain form elements or error messages.",
	google_gmail_list:
		"Keep: subject, from, date, snippet (first line). Drop thread metadata, label IDs.",
	get_jira_issue:
		"Keep: summary, status, assignee, priority, last 2 comments. Drop change history, workflow transitions.",
	workspace_ls: "Keep: first 200 lines or structured data. Drop repetitive content.",
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Summarize a tool result if it exceeds the threshold.
 *
 * - Below threshold: returns content unchanged (no LLM call).
 * - At or below threshold: returns content unchanged.
 * - Above threshold: checks KV cache, then calls Gemini Flash Lite.
 * - On ANY error: returns original content (graceful degradation).
 */
export async function maybeSummarize(
	toolName: string,
	content: string,
	deps: SummarizerDeps,
): Promise<string> {
	// Fast path: content fits in context — no summarization needed
	if (content.length <= SUMMARIZE_THRESHOLD_CHARS) {
		return content;
	}

	try {
		// Compute cache key: summary:{toolName}:{sha256(content)}
		const hash = await sha256(content);
		const cacheKey = `summary:${toolName}:${hash}`;

		// Check KV cache (treat read errors as cache miss)
		let cached: string | null = null;
		try {
			cached = await deps.kvGet(cacheKey);
		} catch (kvErr) {
			console.warn(
				`[tool-summarizer] KV read failed for ${toolName}: ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
			);
		}

		if (cached !== null && cached.length >= KV_CACHE_MIN_LENGTH) {
			return cached;
		}

		// Early guard: skip summarization if credentials are not configured
		if (!deps.aiGatewayBase || !deps.googleAiKey) {
			return content;
		}

		// Build tool-specific system prompt
		const suffix = TOOL_SUFFIXES[toolName] ?? "";
		const systemText = suffix ? `${BASE_SYSTEM_PROMPT}\n\n${suffix}` : BASE_SYSTEM_PROMPT;

		// Call Gemini Flash Lite via AI Gateway (key is in URL per Gemini API convention)
		const url = `${deps.aiGatewayBase}/google-ai-studio/v1beta/models/${encodeURIComponent(MODEL)}:generateContent?key=${deps.googleAiKey}`;

		const geminiBody = {
			contents: [{ role: "user", parts: [{ text: content }] }],
			systemInstruction: { parts: [{ text: systemText }] },
			generationConfig: {
				maxOutputTokens: 2048,
				temperature: 0.1,
			},
		};

		const response = await deps.fetchLlm(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"cf-aig-authorization": `Bearer ${deps.cfAigToken}`,
			},
			body: JSON.stringify(geminiBody),
		});

		if (!response.ok) {
			const apiErr = await classifyGeminiError(response, MODEL);
			if (apiErr.permanent) {
				console.error(
					`[tool-summarizer] PERMANENT Gemini failure for ${toolName}: ${apiErr.message}`,
				);
			} else {
				console.warn(
					`[tool-summarizer] Gemini API error ${apiErr.status} for ${toolName} — returning original`,
				);
			}
			return content;
		}

		const data = (await response.json()) as GeminiGenerateContentResponse;

		const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
		if (!text) {
			console.warn(
				`[tool-summarizer] Gemini returned empty text for ${toolName} — returning original`,
			);
			return content;
		}

		// Cap output at SUMMARIZE_MAX_OUTPUT_CHARS
		const summary =
			text.length > SUMMARIZE_MAX_OUTPUT_CHARS ? text.slice(0, SUMMARIZE_MAX_OUTPUT_CHARS) : text;

		// Write to KV cache (fire-and-forget — write errors are non-fatal)
		try {
			await deps.kvPut(cacheKey, summary, { expirationTtl: KV_TTL_SECONDS });
		} catch (kvErr) {
			console.warn(
				`[tool-summarizer] KV write failed for ${toolName}: ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
			);
		}

		return summary;
	} catch (err) {
		// Sanitize: error messages from fetch failures may contain the full URL
		// including the Gemini API key query parameter — never log raw messages.
		const rawMsg = err instanceof Error ? err.message : String(err);
		const sanitized = rawMsg.replace(/[?&]key=[^\s&]*/gi, "?key=REDACTED");
		console.warn(
			`[tool-summarizer] Unexpected error for ${toolName} — returning original: ${sanitized}`,
		);
		return content;
	}
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

async function sha256(input: string): Promise<string> {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Exported for testing
// ---------------------------------------------------------------------------

export { TOOL_SUFFIXES, BASE_SYSTEM_PROMPT, KV_TTL_SECONDS, KV_CACHE_MIN_LENGTH };
