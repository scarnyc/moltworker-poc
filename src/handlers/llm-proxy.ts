import type { Context } from "hono";
import { detectCacheUsage, getCacheStrategy } from "../routing/prompt-cache";
import { resolveProviderOrDefault } from "../routing/provider-config";
import { anthropicTransformer } from "../routing/transformers/anthropic";
import { googleTransformer } from "../routing/transformers/google";
import { openaiTransformer } from "../routing/transformers/openai";
import type { RequestTransformer, ResponseNormalizer } from "../routing/transformers/types";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

/**
 * POST /api/sandbox/llm/* — Multi-Provider LLM Proxy via AI Gateway
 *
 * OpenClaw's OPENAI_BASE_URL points here. This handler:
 * 1. Auth pre-validated by sandboxAuth() middleware (see worker.ts)
 * 2. Parses model from request body → resolves provider
 * 3. Transforms OpenAI-format request to provider-native format
 * 4. Injects real API key (container never sees credentials)
 * 5. Forwards to AI Gateway (which routes to the correct provider)
 * 6. Normalizes response back to OpenAI format for OpenClaw
 *
 * Security: Container never sees any LLM API keys. Worker injects at proxy time.
 *
 * Supported providers:
 * - OpenAI (gpt-*, o1*, o3*, o4*) — identity passthrough + prompt_cache_retention
 * - Anthropic (claude-*) — OpenAI ↔ Messages API conversion + cache_control
 * - Google (gemini-*) — OpenAI ↔ generateContent conversion
 */

/** Allowlisted OpenAI API paths — only these paths are forwarded to AI Gateway. */
export const ALLOWED_LLM_PATHS = new Set([
	"/v1/chat/completions",
	"/v1/responses",
	"/v1/embeddings",
	"/v1/models",
]);

/** Get the transformer + normalizer for a given provider */
function getTransformer(providerName: string): RequestTransformer & ResponseNormalizer {
	switch (providerName) {
		case "anthropic":
			return anthropicTransformer;
		case "google":
			return googleTransformer;
		default:
			return openaiTransformer;
	}
}

export async function handleLlmProxy(c: Context<{ Bindings: Env }>): Promise<Response> {
	// Auth validated by sandboxAuth() middleware in worker.ts — no duplicate check needed
	const requestId = c.req.header("X-Request-Id") ?? crypto.randomUUID();

	// 1. Parse body — reject malformed JSON early
	let body: Record<string, unknown>;
	try {
		body = (await c.req.json()) as Record<string, unknown>;
	} catch {
		return c.json({ error: "Invalid JSON body" }, 400);
	}

	// 2. Extract and validate the path suffix (e.g., /v1/chat/completions)
	const url = new URL(c.req.url);
	const rawSuffix = url.pathname.replace("/api/sandbox/llm", "");
	// Normalize to prevent path traversal (e.g., /v1/../admin → /admin)
	const pathSuffix = new URL(rawSuffix || "/", "https://placeholder").pathname;

	if (!ALLOWED_LLM_PATHS.has(pathSuffix)) {
		console.warn(`[${requestId}] llm_proxy: blocked disallowed path="${pathSuffix}"`);
		return c.json({ error: "Disallowed LLM API path" }, 400);
	}

	// 3. Resolve provider from model name in request body
	const model = typeof body.model === "string" ? body.model : "";
	const provider = resolveProviderOrDefault(model);
	const transformer = getTransformer(provider.name);

	// Use AI_GATEWAY_BASE for multi-provider routing (provider-agnostic base URL)
	// Falls back to AI_GATEWAY_URL for backwards compatibility with OpenAI-only config
	const gatewayBase = c.env.AI_GATEWAY_BASE ?? c.env.AI_GATEWAY_URL?.replace(/\/openai$/, "");

	console.log(
		`[${requestId}] llm_proxy: model="${model}" provider="${provider.name}" path="${pathSuffix}" cache="${getCacheStrategy(provider.name)}"`,
	);

	// 4. Transform request to provider-native format
	const transformedRequest = transformer.transformRequest(
		body as import("../routing/transformers/types").OpenAIRequestBody,
		c.env,
		gatewayBase,
		pathSuffix,
	);

	try {
		const response = await fetch(transformedRequest.url, {
			method: "POST",
			headers: transformedRequest.headers,
			body: transformedRequest.body,
		});

		// Handle AI Gateway Guardrails blocks (2016 = prompt blocked, 2017 = response blocked)
		if (response.status === 400 || response.status === 403) {
			const cloned = response.clone();
			try {
				const errorBody = (await cloned.json()) as Record<string, unknown>;
				const errCode = Number(errorBody.err_code ?? errorBody.code ?? 0);
				if (errCode === 2016 || errCode === 2017) {
					const blockType = errCode === 2016 ? "prompt_blocked" : "response_blocked";
					console.warn(`[${requestId}] guardrails_block: type="${blockType}" code=${errCode}`);

					// Audit the guardrails block via AuditLogger (Invariant #7 — hash chain)
					const auditLogger =
						(c.get("auditLogger" as never) as AuditLogger | undefined) ?? new AuditLogger(c.env.DB);
					try {
						await auditLogger.log({
							request_id: requestId,
							action: `guardrails_${blockType}`,
							actor: "ai_gateway",
							details: JSON.stringify({
								code: errCode,
								path: pathSuffix,
								provider: provider.name,
								model,
							}),
						});
					} catch (auditErr) {
						console.error(`[${requestId}] Failed to audit guardrails block:`, auditErr);
					}

					return c.json(
						{
							error: {
								message: `Request blocked by AI Gateway guardrails (${blockType})`,
								type: "guardrails_block",
								code: errCode,
							},
						},
						403,
					);
				}
			} catch {
				console.warn(
					`[${requestId}] llm_proxy: AI Gateway ${response.status} response not parseable as JSON — forwarding raw response`,
				);
			}
		}

		// 5. Normalize response if needed (non-OpenAI providers)
		if (transformer.needsNormalization && response.ok && !body.stream) {
			try {
				const responseBody = await response.json();

				// Log cache usage for observability
				const cacheInfo = detectCacheUsage(provider.name, responseBody);
				if (cacheInfo.cached) {
					console.log(
						`[${requestId}] prompt_cache_hit: provider="${provider.name}" cached_tokens=${cacheInfo.cachedTokens}`,
					);
				}

				const normalized = transformer.normalizeResponse(responseBody);
				return c.json(normalized, 200);
			} catch (normalizeErr) {
				console.error(`[${requestId}] Response normalization failed:`, normalizeErr);
				// Fall through to raw response passthrough
			}
		}

		// 6. Stream the response back to the container (OpenAI or streaming or fallback)
		return new Response(response.body, {
			status: response.status,
			headers: {
				"Content-Type": response.headers.get("Content-Type") ?? "application/json",
			},
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : "Unknown error";
		console.error(`[${requestId}] llm_proxy_error: provider="${provider.name}" ${message}`);
		return c.json({ error: `AI Gateway unreachable: ${message}` }, 502);
	}
}
