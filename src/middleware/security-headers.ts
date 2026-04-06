import type { MiddlewareHandler } from "hono";

export const SECURITY_HEADERS: Record<string, string> = {
	"X-Frame-Options": "DENY",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "strict-origin-when-cross-origin",
	"Content-Security-Policy":
		"default-src 'self'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
};

/**
 * Security headers middleware — adds standard protective headers to HTML responses.
 * Applied to /board* and /control* routes (browser-facing).
 *
 * CSP uses unsafe-inline because board-html.ts is a single-file inline app.
 * This is a partial mitigation — documented in audit report.
 */
export function securityHeaders(): MiddlewareHandler {
	return async (c, next) => {
		await next();
		const res = c.res;
		const headers = new Headers(res.headers);
		for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
			headers.set(key, value);
		}
		c.res = new Response(res.body, {
			status: res.status,
			statusText: res.statusText,
			headers,
		});
	};
}
