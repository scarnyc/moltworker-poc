import type { MiddlewareHandler } from "hono";
import { timingSafeEqual } from "../security/timing-safe";
import type { Env } from "../types";

/**
 * Board Auth Middleware
 *
 * Validates BOARD_AUTH_TOKEN on Kanban board routes (/board, /board/api/*).
 * Accepts token via:
 *   1. Authorization: Bearer <token> header
 *   2. ?token=<token> query param (for bookmarkable URLs)
 *
 * Uses constant-time comparison to prevent timing attacks.
 */
export function boardAuth(): MiddlewareHandler<{ Bindings: Env }> {
	return async (c, next) => {
		const expected = c.env.BOARD_AUTH_TOKEN;
		if (!expected) {
			return c.json({ error: "Board auth not configured" }, 503);
		}

		// Try Authorization header first
		const authHeader = c.req.header("Authorization");
		if (authHeader?.startsWith("Bearer ")) {
			const token = authHeader.slice(7);
			if (!token.trim()) {
				return c.json({ error: "Missing or invalid auth token" }, 401);
			}
			if (timingSafeEqual(token, expected)) {
				await next();
				return;
			}
			return c.json({ error: "Invalid auth token" }, 401);
		}

		// Fall back to query param
		const queryToken = c.req.query("token");
		if (queryToken?.trim() && timingSafeEqual(queryToken, expected)) {
			await next();
			return;
		}

		return c.json({ error: "Missing or invalid auth token" }, 401);
	};
}
