import type { MiddlewareHandler } from "hono";
import type { Env } from "../types";
import { timingSafeEqual } from "./timing-safe";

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
