import type { MiddlewareHandler } from "hono";
import type { Env } from "../types";

/**
 * Sandbox Auth Middleware
 *
 * Validates SANDBOX_AUTH_TOKEN on container-facing routes:
 * - /api/mcp (MCP server)
 * - /api/sandbox/* (LLM proxy, Google auth)
 *
 * Two auth layers in the Worker:
 * - Human requests -> Zero Trust JWT (CF-Access-Jwt-Assertion) via jwt-validation middleware
 * - Container requests -> SANDBOX_AUTH_TOKEN Bearer header via this middleware
 *
 * Uses constant-time comparison to prevent timing attacks.
 */
export function sandboxAuth(): MiddlewareHandler<{ Bindings: Env }> {
	return async (c, next) => {
		const authHeader = c.req.header("Authorization");
		if (!authHeader) {
			return c.json({ error: "Missing Authorization header" }, 401);
		}

		if (!authHeader.startsWith("Bearer ")) {
			return c.json({ error: "Invalid auth scheme, expected Bearer" }, 401);
		}

		const token = authHeader.slice(7); // "Bearer ".length
		const expected = c.env.SANDBOX_AUTH_TOKEN;

		if (!timingSafeEqual(token, expected)) {
			return c.json({ error: "Invalid sandbox auth token" }, 401);
		}

		await next();
	};
}

/**
 * Constant-time string comparison to prevent timing attacks.
 * Encodes both strings to fixed-length buffers for comparison.
 */
function timingSafeEqual(a: string, b: string): boolean {
	const encoder = new TextEncoder();
	const bufA = encoder.encode(a);
	const bufB = encoder.encode(b);

	if (bufA.byteLength !== bufB.byteLength) {
		// Still do a comparison to avoid leaking length info via timing
		const dummy = new Uint8Array(bufA.byteLength);
		crypto.subtle.timingSafeEqual?.(bufA, dummy);
		return false;
	}

	// Workers runtime provides crypto.subtle.timingSafeEqual
	if (typeof crypto.subtle.timingSafeEqual === "function") {
		return crypto.subtle.timingSafeEqual(bufA, bufB);
	}

	// Fallback: manual constant-time comparison
	let result = 0;
	for (let i = 0; i < bufA.byteLength; i++) {
		result |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
	}
	return result === 0;
}
