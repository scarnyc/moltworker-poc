import type { Context } from "hono";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

/**
 * POST /api/sandbox/llm/* — LLM Proxy to AI Gateway
 *
 * OpenClaw's OPENAI_BASE_URL points here. This handler:
 * 1. Auth pre-validated by sandboxAuth() middleware (see worker.ts)
 * 2. Strips sandbox auth, injects OPENAI_API_KEY
 * 3. Forwards to AI Gateway (which routes to GPT 4.5)
 * 4. Returns response to container
 *
 * Security: Container never sees OPENAI_API_KEY. Worker injects at proxy time.
 */
/** Allowlisted OpenAI API paths — only these paths are forwarded to AI Gateway. */
export const ALLOWED_LLM_PATHS = new Set([
	"/v1/chat/completions",
	"/v1/responses",
	"/v1/embeddings",
	"/v1/models",
]);

export async function handleLlmProxy(c: Context<{ Bindings: Env }>): Promise<Response> {
	// Auth validated by sandboxAuth() middleware in worker.ts — no duplicate check needed
	const requestId = c.req.header("X-Request-Id") ?? crypto.randomUUID();

	// 1. Parse body — reject malformed JSON early
	let body: unknown;
	try {
		body = await c.req.json();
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

	// 3. Forward to AI Gateway with real API key — never expose OPENAI_API_KEY to container
	const gatewayUrl = `${c.env.AI_GATEWAY_URL}${pathSuffix}`;
	console.log(`[${requestId}] llm_proxy: path="${pathSuffix}" gateway="${c.env.AI_GATEWAY_URL}"`);

	try {
		const response = await fetch(gatewayUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${c.env.OPENAI_API_KEY}`,
				"cf-aig-authorization": `Bearer ${c.env.CF_AIG_TOKEN}`,
			},
			body: JSON.stringify(body),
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
							details: JSON.stringify({ code: errCode, path: pathSuffix }),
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

		// Stream the response back to the container
		return new Response(response.body, {
			status: response.status,
			headers: {
				"Content-Type": response.headers.get("Content-Type") ?? "application/json",
			},
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : "Unknown error";
		console.error(`[${requestId}] llm_proxy_error: ${message}`);
		return c.json({ error: `AI Gateway unreachable: ${message}` }, 502);
	}
}
