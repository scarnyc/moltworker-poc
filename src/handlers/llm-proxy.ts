import type { Context } from "hono";
import type { Env } from "../types";

/**
 * Extended env type for the LLM proxy handler.
 * SANDBOX_AUTH_TOKEN and AI_GATEWAY_URL are added here as they are
 * specific to the proxy route and not yet in the shared Env type.
 */
type LlmProxyEnv = Env & {
	SANDBOX_AUTH_TOKEN: string;
	AI_GATEWAY_URL: string;
};

/**
 * POST /api/sandbox/llm/* — LLM Proxy to AI Gateway
 *
 * OpenClaw's OPENAI_BASE_URL points here. This handler:
 * 1. Validates SANDBOX_AUTH_TOKEN
 * 2. Strips sandbox auth, injects OPENAI_API_KEY
 * 3. Forwards to AI Gateway (which routes to GPT 4.5)
 * 4. Returns response to container
 *
 * Security: Container never sees OPENAI_API_KEY. Worker injects at proxy time.
 */
export async function handleLlmProxy(c: Context<{ Bindings: LlmProxyEnv }>): Promise<Response> {
	// 1. Validate SANDBOX_AUTH_TOKEN
	const authHeader = c.req.header("Authorization");
	const token = authHeader?.replace("Bearer ", "");
	if (!token || token !== c.env.SANDBOX_AUTH_TOKEN) {
		return c.json({ error: "Unauthorized" }, 401);
	}

	// 2. Parse body — reject malformed JSON early
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: "Invalid JSON body" }, 400);
	}

	// 3. Extract the path suffix (e.g., /v1/chat/completions)
	const url = new URL(c.req.url);
	const pathSuffix = url.pathname.replace("/api/sandbox/llm", "");

	// 4. Forward to AI Gateway with real API key — never expose OPENAI_API_KEY to container
	const gatewayUrl = `${c.env.AI_GATEWAY_URL}${pathSuffix}`;

	// 5. Audit log the request before forwarding
	const requestId = c.req.header("X-Request-Id") ?? crypto.randomUUID();
	console.log(`[${requestId}] llm_proxy: path="${pathSuffix}" gateway="${c.env.AI_GATEWAY_URL}"`);

	try {
		const response = await fetch(gatewayUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${c.env.OPENAI_API_KEY}`,
			},
			body: JSON.stringify(body),
		});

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
