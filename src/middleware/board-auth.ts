import type { MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { timingSafeEqual } from "../security/timing-safe";
import type { Env } from "../types";

/**
 * Board Auth Middleware
 *
 * Validates BOARD_AUTH_TOKEN on Kanban board routes (/board, /board/api/*).
 * Accepts token via (checked in order):
 *   1. Authorization: Bearer <token> header (MCP tools / programmatic access)
 *   2. board_session cookie (browser — HttpOnly, Secure, SameSite=Strict)
 *   3. ?token=<token> query param (initial login — sets the cookie)
 *
 * On successful auth via query param, sets an HttpOnly cookie so the browser
 * sends it automatically on refresh. The token never touches JavaScript.
 *
 * Uses constant-time comparison to prevent timing attacks.
 */
export function boardAuth(options?: {
	cookieName?: string;
	cookiePath?: string;
}): MiddlewareHandler<{ Bindings: Env }> {
	const cookieName = options?.cookieName ?? "board_session";
	const cookiePath = options?.cookiePath ?? "/board";

	return async (c, next) => {
		const expected = c.env.BOARD_AUTH_TOKEN;
		if (!expected) {
			return c.json({ error: "Board auth not configured" }, 503);
		}

		// 1. Authorization: Bearer header (MCP tools)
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

		// 2. Cookie (browser refresh)
		const cookieToken = getCookie(c, cookieName);
		if (cookieToken?.trim() && timingSafeEqual(cookieToken, expected)) {
			await next();
			return;
		}

		// 3. Query param (initial login — sets cookie for future requests)
		const queryToken = c.req.query("token");
		if (queryToken?.trim() && timingSafeEqual(queryToken, expected)) {
			setCookie(c, cookieName, queryToken, {
				httpOnly: true,
				secure: true,
				sameSite: "Strict",
				path: cookiePath,
				maxAge: 60 * 60 * 24 * 30, // 30 days
			});
			await next();
			return;
		}

		return c.json({ error: "Missing or invalid auth token" }, 401);
	};
}
