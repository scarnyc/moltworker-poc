import type { Context } from "hono";
import { SpanAttr } from "../observability/attributes";
import { withSpan } from "../observability/tracer";
import { detectCacheUsage, getCacheStrategy } from "../routing/prompt-cache";
import {
	ModelNameSchema,
	type ProviderName,
	resolveProviderOrDefault,
} from "../routing/provider-config";
import { anthropicTransformer } from "../routing/transformers/anthropic";
import { googleTransformer } from "../routing/transformers/google";
import { openaiTransformer } from "../routing/transformers/openai";
import type { RequestTransformer, ResponseNormalizer } from "../routing/transformers/types";
import { filterCredentials } from "../security/credential-filter";
import { scrubPii } from "../security/pii-filter";
import { AuditLogger } from "../services/audit-logger";
import {
	type PressureDeps,
	checkContextPressure,
	trackTokenUsage,
} from "../services/context-pressure";
import type { Env } from "../types";

/** LLM proxy timeout — longer than MCP tool default (30s) because reasoning models can take 60-90s */
export const LLM_PROXY_TIMEOUT_MS = 120_000; // 2 minutes

/** Streaming LLM timeout — longer because SSE streams may have long gaps between chunks during reasoning */
export const LLM_PROXY_STREAM_TIMEOUT_MS = 300_000; // 5 minutes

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

/** Allowlisted LLM API paths — only these paths are forwarded to AI Gateway. */
export const ALLOWED_LLM_PATHS = new Set([
	"/v1/chat/completions",
	"/chat/completions", // OpenClaw omits /v1/ prefix
	"/v1/responses",
	"/responses", // OpenClaw may omit /v1/ prefix
	"/v1/embeddings",
	"/v1/models",
	"/v1/messages", // Anthropic Messages API (native passthrough for Claude Code)
]);

/**
 * Type-safe transformer map — adding a new ProviderName without a transformer
 * entry is a compile error (Record<ProviderName, ...> requires all keys).
 */
const TRANSFORMERS: Record<ProviderName, RequestTransformer & ResponseNormalizer> = {
	openai: openaiTransformer,
	anthropic: anthropicTransformer,
	google: googleTransformer,
};

/** Get the transformer + normalizer for a given provider */
function getTransformer(providerName: ProviderName): RequestTransformer & ResponseNormalizer {
	return TRANSFORMERS[providerName];
}

export async function handleLlmProxy(c: Context<{ Bindings: Env }>): Promise<Response> {
	// Auth validated by sandboxAuth() middleware in worker.ts — no duplicate check needed
	const requestId = c.req.header("X-Request-Id") ?? crypto.randomUUID();
	const auditLogger =
		(c.get("auditLogger" as never) as AuditLogger | undefined) ?? new AuditLogger(c.env.DB);
	const sessionId = c.req.header("X-Session-ID") ?? "";

	// Construct PressureDeps once — reused for pressure check, non-streaming tracking, and streaming tracking
	const pressureDeps: PressureDeps = {
		kvGet: (key) => c.env.KV.get(key),
		kvPut: (key, value, opts) => c.env.KV.put(key, value, opts),
	};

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
	// Normalize path: default empty to /v1/chat/completions, add /v1/ prefix if missing
	let pathSuffix: string;
	if (!rawSuffix || rawSuffix === "/") {
		pathSuffix = "/v1/chat/completions";
	} else {
		pathSuffix = new URL(rawSuffix, "https://placeholder").pathname;
		// OpenClaw omits /v1/ prefix — normalize for AI Gateway
		if (pathSuffix === "/chat/completions" || pathSuffix === "/responses") {
			pathSuffix = `/v1${pathSuffix}`;
		}
	}

	if (!ALLOWED_LLM_PATHS.has(pathSuffix)) {
		console.warn(
			`[${requestId}] llm_proxy: blocked disallowed path="${pathSuffix}" (raw="${rawSuffix}" url="${url.pathname}")`,
		);
		return c.json({ error: `Disallowed LLM API path: ${pathSuffix}` }, 400);
	}

	// ---------------------------------------------------------------------------
	// Anthropic-native passthrough — Claude Code sends Anthropic Messages API
	// format directly. Skip the OpenAI→Anthropic transformation, inject real
	// ANTHROPIC_API_KEY, and forward to AI Gateway's /anthropic/v1/messages.
	// ---------------------------------------------------------------------------
	if (pathSuffix === "/v1/messages") {
		return handleAnthropicPassthrough(c, body, requestId, auditLogger);
	}

	// 3. Validate and resolve provider from model name in request body
	// Model is optional for some paths (e.g., /v1/models), but validated when present
	let model = "";
	if (typeof body.model === "string" && body.model.length > 0) {
		const modelParsed = ModelNameSchema.safeParse(body.model);
		if (!modelParsed.success) {
			return c.json({ error: "Invalid model name (max 128 chars, alphanumeric)" }, 400);
		}
		model = modelParsed.data;
	}
	const provider = resolveProviderOrDefault(model);
	const transformer = getTransformer(provider.name);

	// Use AI_GATEWAY_BASE for multi-provider routing (provider-agnostic base URL)
	// Falls back to AI_GATEWAY_URL for backwards compatibility with OpenAI-only config
	const gatewayBase = c.env.AI_GATEWAY_BASE ?? c.env.AI_GATEWAY_URL?.replace(/\/openai$/, "");
	if (!gatewayBase) {
		console.error(`[${requestId}] llm_proxy: AI_GATEWAY_BASE and AI_GATEWAY_URL are both unset`);
		return c.json({ error: "LLM proxy misconfigured: no AI Gateway URL" }, 500);
	}

	console.log(
		`[${requestId}] llm_proxy: model="${model}" provider="${provider.name}" path="${pathSuffix}" cache="${getCacheStrategy(provider.name)}"`,
	);

	// Context pressure signaling (R11)
	if (sessionId) {
		const pressureMsg = await checkContextPressure(sessionId, pressureDeps);
		if (pressureMsg) {
			// Inject pressure signal into messages or input
			if (body.messages && Array.isArray(body.messages)) {
				body.messages = [{ role: "system" as const, content: pressureMsg }, ...body.messages];
			} else if (body.input != null) {
				const originalInput =
					typeof body.input === "string" ? body.input : JSON.stringify(body.input);
				body.input = `${pressureMsg}\n\n${originalInput}`;
			}
		}
	}

	// 4. Transform request to provider-native format
	// Force non-streaming for providers that need response normalization — SSE stream
	// normalization (Anthropic SSE → OpenAI SSE) is not yet implemented. Without this,
	// Anthropic/Google streaming responses pass through in their native SSE format, which
	// OpenClaw cannot parse (expects OpenAI SSE format).
	// TODO: implement SSE stream normalization for Anthropic/Google to restore streaming
	const originalStream = !!body.stream;
	if (transformer.needsNormalization && body.stream) {
		body.stream = false;
	}

	// Pre-transform: if this is a Responses API request (input, not messages) and
	// the provider is NOT OpenAI, convert to Chat Completions format first.
	// Non-OpenAI transformers (Anthropic, Google) expect the messages array.
	let transformBody = body as import("../routing/transformers/types").OpenAIRequestBody;
	if (provider.name !== "openai" && !transformBody.messages && transformBody.input != null) {
		const input = transformBody.input;
		const userContent = typeof input === "string" ? input : JSON.stringify(input);
		transformBody = {
			...transformBody,
			messages: [{ role: "user" as const, content: userContent }],
		};
		console.log(
			`[${requestId}] llm_proxy: converted Responses API input → messages for provider="${provider.name}"`,
		);
	}

	const transformedRequest = transformer.transformRequest(
		transformBody,
		c.env,
		gatewayBase,
		pathSuffix,
	);

	// Log the URL for diagnostics — strip query params to avoid leaking API keys
	// (Google transformer embeds GOOGLE_AI_KEY as ?key= query param)
	const sanitizedUrl = new URL(transformedRequest.url);
	sanitizedUrl.search = "";
	console.log(
		`[${requestId}] llm_proxy_fetch: url="${sanitizedUrl.toString()}" stream=${!!body.stream}`,
	);

	// Audit LLM proxy request initiation (Invariant #2 — log before execution)
	try {
		await auditLogger.logBestEffort({
			request_id: requestId,
			action: "llm_proxy_request",
			actor: "sandbox",
			details: JSON.stringify({
				model,
				provider: provider.name,
				path: pathSuffix,
				stream: !!body.stream,
				streamOverridden: originalStream && !body.stream,
				reasoningEffort:
					(body.reasoning as Record<string, unknown> | undefined)?.effort ??
					(body.thinking as Record<string, unknown> | undefined)?.type ??
					"unset",
			}),
		});
	} catch {
		// Best-effort — don't block the LLM call
	}

	// Select timeout based on streaming mode — streams need longer timeouts
	const timeoutMs = body.stream ? LLM_PROXY_STREAM_TIMEOUT_MS : LLM_PROXY_TIMEOUT_MS;
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const llmStart = Date.now();
		const response = await withSpan(
			"llm.proxy.request",
			{
				[SpanAttr.LLM_PROVIDER]: provider.name,
				[SpanAttr.LLM_MODEL]: model,
				[SpanAttr.LLM_PATH]: pathSuffix,
				[SpanAttr.LLM_STREAM]: !!body.stream,
				[SpanAttr.LLM_STREAM_ORIGINAL]: originalStream,
				[SpanAttr.SESSION_ID]: sessionId,
				[SpanAttr.REQUEST_ID]: requestId,
			},
			async (span) => {
				const resp = await fetch(transformedRequest.url, {
					method: "POST",
					headers: transformedRequest.headers,
					body: transformedRequest.body,
					signal: controller.signal,
				});
				span.setAttribute(SpanAttr.LLM_STATUS_CODE, resp.status);
				span.setAttribute(SpanAttr.LLM_DURATION_MS, Date.now() - llmStart);
				return resp;
			},
		);
		clearTimeout(timeoutId);

		// Handle AI Gateway Guardrails blocks (2016 = prompt blocked, 2017 = response blocked)
		if (response.status === 400 || response.status === 403) {
			const cloned = response.clone();
			try {
				const errorBody = (await cloned.json()) as Record<string, unknown>;
				const errCode = Number(errorBody.err_code ?? errorBody.code ?? 0);
				if (errCode === 2016 || errCode === 2017) {
					const blockType = errCode === 2016 ? "prompt_blocked" : "response_blocked";
					console.warn(`[${requestId}] guardrails_block: type="${blockType}" code=${errCode}`);

					// Audit the guardrails block (Invariant #2 — all actions audited)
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
			// Clone before consuming — response.json() drains the body stream
			const normalizeClone = response.clone();
			try {
				const responseBody = await normalizeClone.json();

				// Log cache usage for observability
				const cacheInfo = detectCacheUsage(provider.name, responseBody);
				if (cacheInfo.cached) {
					console.log(
						`[${requestId}] prompt_cache_hit: provider="${provider.name}" cached_tokens=${cacheInfo.cachedTokens}`,
					);
				}

				const normalized = transformer.normalizeResponse(responseBody);

				// Track token usage for context pressure (R11)
				if (sessionId && normalized.usage) {
					trackTokenUsage(
						sessionId,
						{
							prompt_tokens: normalized.usage.prompt_tokens ?? 0,
							completion_tokens: normalized.usage.completion_tokens ?? 0,
						},
						pressureDeps,
					).catch((err) => console.error(`[${requestId}] token tracking failed:`, err));
				}

				// Scrub credentials and PII from response content (Invariants #1, #10)
				if (normalized.choices) {
					for (const choice of normalized.choices) {
						if (choice.message?.content && typeof choice.message.content === "string") {
							choice.message.content = scrubPii(filterCredentials(choice.message.content));
						}
					}
				}

				// Audit successful LLM proxy call (Invariant #2 — non-streaming only)
				try {
					await auditLogger.logBestEffort({
						request_id: requestId,
						action: "llm_proxy_success",
						actor: "sandbox",
						details: JSON.stringify({
							model,
							provider: provider.name,
							reasoningEffort:
								(body.reasoning as Record<string, unknown> | undefined)?.effort ??
								(body.thinking as Record<string, unknown> | undefined)?.type ??
								"unset",
						}),
					});
				} catch {
					// Best-effort — don't block response on audit failure
				}

				// If caller originally requested streaming, wrap normalized response as
				// OpenAI SSE — OpenClaw expects `delta` fields + text/event-stream Content-Type.
				// Non-streaming format uses `message`; streaming uses `delta`.
				if (originalStream) {
					const chunk = JSON.stringify({
						...normalized,
						object: "chat.completion.chunk",
						choices: normalized.choices?.map((ch) => ({
							index: ch.index,
							delta: ch.message,
							finish_reason: ch.finish_reason,
						})),
					});
					const sseBody = `data: ${chunk}\n\ndata: [DONE]\n\n`;
					return new Response(sseBody, {
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
					});
				}

				return c.json(normalized, 200);
			} catch (normalizeErr) {
				console.error(
					`[${requestId}] Response normalization failed, returning raw response:`,
					normalizeErr instanceof Error ? normalizeErr.message : normalizeErr,
				);
				// Fall through to raw response passthrough using the ORIGINAL unconsumed response
			}
		}

		// Audit successful LLM proxy calls (Invariant #2)
		// Covers: OpenAI passthrough, streaming, and normalization-failed fallback.
		// Non-streaming normalized providers (Anthropic, Google) are audited above after transformation.
		if (response.ok && (!transformer.needsNormalization || !!body.stream)) {
			try {
				await auditLogger.logBestEffort({
					request_id: requestId,
					action: body.stream ? "llm_proxy_stream_success" : "llm_proxy_success",
					actor: "sandbox",
					details: JSON.stringify({
						model,
						provider: provider.name,
						reasoningEffort:
							(body.reasoning as Record<string, unknown> | undefined)?.effort ??
							(body.thinking as Record<string, unknown> | undefined)?.type ??
							"unset",
					}),
				});
			} catch {
				// Best-effort — don't block response on audit failure
			}
		}

		// Track token usage from streaming responses (R11)
		if (sessionId && body.stream && response.body) {
			let tailBuffer = "";
			const transform = new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					controller.enqueue(chunk);
					const text = new TextDecoder().decode(chunk);
					tailBuffer += text;
					if (tailBuffer.length > 2048) {
						tailBuffer = tailBuffer.slice(-2048);
					}
				},
				flush() {
					// Brace-counting parser — handles nested objects like
					// {"usage": {"prompt_tokens": 10, "prompt_tokens_details": {"cached_tokens": 50}, ...}}
					const usageStart = tailBuffer.indexOf('"usage"');
					if (usageStart >= 0) {
						const braceStart = tailBuffer.indexOf("{", usageStart);
						if (braceStart >= 0) {
							let depth = 0;
							let braceEnd = -1;
							for (let i = braceStart; i < tailBuffer.length; i++) {
								if (tailBuffer[i] === "{") depth++;
								else if (tailBuffer[i] === "}") {
									depth--;
									if (depth === 0) {
										braceEnd = i;
										break;
									}
								}
							}
							if (braceEnd > braceStart) {
								const usageStr = tailBuffer.slice(braceStart, braceEnd + 1);
								try {
									const usage = JSON.parse(usageStr);
									if (usage?.prompt_tokens != null) {
										trackTokenUsage(
											sessionId,
											{
												prompt_tokens: usage.prompt_tokens ?? 0,
												completion_tokens: usage.completion_tokens ?? 0,
											},
											pressureDeps,
										).catch((err) =>
											console.warn(
												`[${requestId}] streaming token tracking failed:`,
												err instanceof Error ? err.message : err,
											),
										);
									}
								} catch (parseErr) {
									console.warn(
										`[${requestId}] streaming usage extraction failed:`,
										parseErr instanceof Error ? parseErr.message : parseErr,
									);
								}
							}
						}
					}
				},
			});

			// Note: only Content-Type is forwarded (matches step-6 passthrough behavior).
			// If step 6 adds more headers in the future, update this return path too.
			return new Response(response.body.pipeThrough(transform), {
				status: response.status,
				headers: {
					"Content-Type": response.headers.get("Content-Type") ?? "text/event-stream",
				},
			});
		}

		// 6. Stream the response back to the container (OpenAI or streaming or fallback)
		return new Response(response.body, {
			status: response.status,
			headers: {
				"Content-Type": response.headers.get("Content-Type") ?? "application/json",
			},
		});
	} catch (error) {
		clearTimeout(timeoutId);

		// Distinguish timeout from other errors
		if (error instanceof DOMException && error.name === "AbortError") {
			console.error(
				`[${requestId}] llm_proxy_timeout: provider="${provider.name}" model="${model}" path="${pathSuffix}" timeout=${timeoutMs}ms`,
			);
			try {
				await auditLogger.logBestEffort({
					request_id: requestId,
					action: "llm_proxy_timeout",
					actor: "system",
					details: JSON.stringify({
						provider: provider.name,
						model,
						path: pathSuffix,
						timeoutMs,
					}),
				});
			} catch {
				// Best-effort
			}
			return c.json({ error: `LLM request timed out after ${timeoutMs / 1000}s` }, 504);
		}

		const rawMessage = error instanceof Error ? error.message : "Unknown error";
		const message = filterCredentials(rawMessage);
		console.error(`[${requestId}] llm_proxy_error: provider="${provider.name}" ${message}`);

		// Audit the error (Invariant #2)
		try {
			await auditLogger.logBestEffort({
				request_id: requestId,
				action: "llm_proxy_error",
				actor: "system",
				details: JSON.stringify({
					model,
					provider: provider.name,
					path: pathSuffix,
					error: message,
				}),
			});
		} catch {
			// Best-effort
		}

		return c.json({ error: `AI Gateway unreachable: ${message}` }, 502);
	}
}

// ---------------------------------------------------------------------------
// Anthropic-native passthrough for Claude Code containers
// ---------------------------------------------------------------------------

/**
 * Handle Anthropic Messages API requests (POST /v1/messages) from Claude Code.
 *
 * Claude Code sends requests in Anthropic format natively. Instead of converting
 * to OpenAI format and back, we inject the real ANTHROPIC_API_KEY and forward
 * directly to AI Gateway's /anthropic/v1/messages endpoint.
 *
 * Security: same as the main proxy — container never sees the real API key.
 * Auth is pre-validated by sandboxAuth() middleware.
 */
async function handleAnthropicPassthrough(
	c: Context<{ Bindings: Env }>,
	body: Record<string, unknown>,
	requestId: string,
	auditLogger: AuditLogger,
): Promise<Response> {
	const gatewayBase = c.env.AI_GATEWAY_BASE ?? c.env.AI_GATEWAY_URL?.replace(/\/openai$/, "");
	if (!gatewayBase) {
		return c.json({ error: "LLM proxy misconfigured: no AI Gateway URL" }, 500);
	}

	const model = typeof body.model === "string" ? body.model : "unknown";
	const isStreaming = !!body.stream;

	console.log(
		`[${requestId}] llm_proxy_anthropic_passthrough: model="${model}" stream=${isStreaming}`,
	);

	// Audit the request (Invariant #2)
	try {
		await auditLogger.logBestEffort({
			request_id: requestId,
			action: "llm_proxy_request",
			actor: "sandbox",
			details: JSON.stringify({
				model,
				provider: "anthropic",
				path: "/v1/messages",
				stream: isStreaming,
				passthrough: true,
			}),
		});
	} catch {
		// Best-effort
	}

	const targetUrl = `${gatewayBase}/anthropic/v1/messages`;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"anthropic-version": "2023-06-01",
		"x-api-key": c.env.ANTHROPIC_API_KEY,
		"cf-aig-authorization": `Bearer ${c.env.CF_AIG_TOKEN}`,
	};

	// Preserve beta headers from the original request (e.g., prompt caching)
	const betaHeader = c.req.header("anthropic-beta");
	if (betaHeader) {
		headers["anthropic-beta"] = betaHeader;
	}

	const timeoutMs = isStreaming ? LLM_PROXY_STREAM_TIMEOUT_MS : LLM_PROXY_TIMEOUT_MS;
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const response = await withSpan(
			"llm.proxy.anthropic_passthrough",
			{
				[SpanAttr.LLM_PROVIDER]: "anthropic",
				[SpanAttr.LLM_MODEL]: model,
				[SpanAttr.LLM_PATH]: "/v1/messages",
				[SpanAttr.LLM_STREAM]: isStreaming,
				[SpanAttr.REQUEST_ID]: requestId,
			},
			async (span) => {
				const resp = await fetch(targetUrl, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
					signal: controller.signal,
				});
				span.setAttribute(SpanAttr.LLM_STATUS_CODE, resp.status);
				return resp;
			},
		);
		clearTimeout(timeoutId);

		// Audit success (Invariant #2)
		if (response.ok) {
			try {
				await auditLogger.logBestEffort({
					request_id: requestId,
					action: isStreaming ? "llm_proxy_stream_success" : "llm_proxy_success",
					actor: "sandbox",
					details: JSON.stringify({ model, provider: "anthropic", passthrough: true }),
				});
			} catch {
				// Best-effort
			}
		}

		// Invariants #1, #10: scrub credentials and PII from non-streaming responses.
		// Streaming responses bypass filtering (matches existing TODO for SSE normalization).
		if (response.ok && !isStreaming) {
			try {
				const responseBody = (await response.json()) as Record<string, unknown>;
				// Anthropic format: { content: [{ type: "text", text: "..." }, ...] }
				if (Array.isArray(responseBody.content)) {
					for (const block of responseBody.content) {
						const b = block as Record<string, unknown>;
						if (typeof b.text === "string") {
							b.text = scrubPii(filterCredentials(b.text));
						}
					}
				}
				return c.json(responseBody, 200);
			} catch (normalizeErr) {
				console.error(
					`[${requestId}] Anthropic passthrough filtering failed, returning raw:`,
					normalizeErr instanceof Error ? normalizeErr.message : normalizeErr,
				);
				// Fall through to raw response — better than blocking the call entirely
			}
		}

		// Streaming or fallback: return response as-is
		// TODO: implement SSE stream filtering for Anthropic (same gap as main proxy path)
		return new Response(response.body, {
			status: response.status,
			headers: {
				"Content-Type": response.headers.get("Content-Type") ?? "application/json",
			},
		});
	} catch (error) {
		clearTimeout(timeoutId);

		if (error instanceof DOMException && error.name === "AbortError") {
			return c.json({ error: `LLM request timed out after ${timeoutMs / 1000}s` }, 504);
		}

		const message = filterCredentials(error instanceof Error ? error.message : "Unknown error");
		console.error(`[${requestId}] llm_proxy_anthropic_passthrough_error: ${message}`);
		return c.json({ error: `AI Gateway unreachable: ${message}` }, 502);
	}
}
