import { switchPort } from "@cloudflare/containers";
import type { Context } from "hono";
import { ACTIVE_CONTAINER_KV_KEY } from "../container/openclaw-container";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

const GATEWAY_PORT = 18789;

/** DO ID format: hex string from newUniqueId().toString() */
const DO_ID_PATTERN = /^[a-f0-9]+$/;

/**
 * Headers safe to forward from the container response to the browser.
 * Blocks Set-Cookie (auth cookie injection), Location (open redirect),
 * and other security-sensitive headers from the container gateway.
 */
const RESPONSE_HEADER_ALLOWLIST = new Set([
	"content-type",
	"content-length",
	"content-encoding",
	"cache-control",
	"etag",
	"last-modified",
	"vary",
	"x-request-id",
]);

/**
 * Proxies requests to the OpenClaw gateway's Control UI running inside the container.
 *
 * Flow: strip /control prefix → get DO stub from KV-tracked ID → switchPort to
 * gateway port → inject <base href> for HTML responses so relative asset paths
 * resolve correctly under the /control/ prefix.
 *
 * Security: Auth headers are stripped before forwarding (Invariant #1). Response
 * headers are allowlisted to prevent cookie injection (Invariant #1). PII scrubbing
 * is intentionally skipped — this endpoint is for the system operator who needs
 * to see raw agent/gateway state. Access is gated by BOARD_AUTH_TOKEN.
 *
 * WebSocket upgrades are handled automatically by the Container SDK's fetch().
 */
export async function handleControlProxy(
	c: Context<{ Bindings: Env }>,
	deps = defaultDeps,
): Promise<Response> {
	const auditLogger = new AuditLogger(c.env.DB);

	// 1. Look up active container DO ID
	let doId: string | null;
	try {
		doId = await c.env.KV.get(ACTIVE_CONTAINER_KV_KEY);
	} catch (kvErr) {
		console.error(
			`[control-proxy] KV.get failed: ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
		);
		return c.html(
			renderStatusPage("Service Unavailable", "Unable to look up container state. Try again."),
			503,
		);
	}

	if (!doId) {
		return c.html(
			renderStatusPage("No Active Container", "Start a session to launch the OpenClaw agent."),
			503,
		);
	}

	// Validate DO ID format (defense-in-depth — KV is internally managed but could be corrupted)
	if (!DO_ID_PATTERN.test(doId)) {
		console.error(`[control-proxy] Invalid DO ID format in KV: ${doId.slice(0, 20)}...`);
		try {
			await c.env.KV.delete(ACTIVE_CONTAINER_KV_KEY);
		} catch {
			/* non-fatal */
		}
		return c.html(
			renderStatusPage("Container Unreachable", "Invalid container reference. Try again."),
			502,
		);
	}

	// 2. Get DO stub from stored ID + rewrite path + forward
	try {
		const id = c.env.CONTAINERS.idFromString(doId);
		const stub = c.env.CONTAINERS.get(id);

		// 3. Rewrite path: /control/foo → /foo, /control → /
		const url = new URL(c.req.url);
		url.pathname = url.pathname.replace(/^\/control\/?/, "/") || "/";

		// 4. Build sanitized request — strip auth headers (Invariant #1: no credentials to container)
		const sanitizedHeaders = new Headers(c.req.raw.headers);
		sanitizedHeaders.delete("Authorization");
		sanitizedHeaders.delete("Cookie");
		const proxyReq = new Request(url.toString(), {
			method: c.req.method,
			headers: sanitizedHeaders,
			body: c.req.raw.body,
		});

		// 5. Forward to container gateway via switchPort
		const resp = await deps.fetchContainer(stub, proxyReq, GATEWAY_PORT);

		// Audit the proxy request (best-effort, non-blocking)
		auditLogger.logBestEffort({
			request_id: crypto.randomUUID(),
			action: "control_proxy",
			actor: "board_auth",
			details: JSON.stringify({
				method: c.req.method,
				path: url.pathname,
				status: resp.status,
			}),
		});

		// 6. Inject <base href> for successful HTML responses (preserve allowlisted headers)
		const ct = resp.headers.get("content-type") || "";
		if (ct.includes("text/html")) {
			let html = await resp.text();
			if (resp.ok && html.includes("<head>") && !html.includes("<base ")) {
				html = html.replace("<head>", '<head><base href="/control/">');
			}
			return new Response(html, {
				status: resp.status,
				headers: filterResponseHeaders(resp.headers),
			});
		}

		// 7. Non-HTML responses — return with allowlisted headers
		return new Response(resp.body, {
			status: resp.status,
			headers: filterResponseHeaders(resp.headers),
		});
	} catch (err) {
		// Container likely stopped or KV value corrupted — clean up stale entry
		console.error("[control-proxy] proxy failed:", err);

		auditLogger.logBestEffort({
			request_id: crypto.randomUUID(),
			action: "control_proxy_error",
			actor: "board_auth",
			details: JSON.stringify({
				error: err instanceof Error ? err.message : String(err),
			}),
		});

		try {
			await c.env.KV.delete(ACTIVE_CONTAINER_KV_KEY);
		} catch (kvDelErr) {
			console.error(
				`[control-proxy] KV.delete failed (non-fatal): ${kvDelErr instanceof Error ? kvDelErr.message : String(kvDelErr)}`,
			);
		}
		return c.html(
			renderStatusPage(
				"Container Unreachable",
				"The container may have stopped. Send a new message to restart.",
			),
			502,
		);
	}
}

/** Filters response headers to the allowlist — blocks Set-Cookie, Location, etc. */
function filterResponseHeaders(headers: Headers): Headers {
	const filtered = new Headers();
	for (const [key, value] of headers.entries()) {
		if (RESPONSE_HEADER_ALLOWLIST.has(key.toLowerCase())) {
			filtered.set(key, value);
		}
	}
	return filtered;
}

/** Renders a minimal styled status page for error states. */
function renderStatusPage(title: string, message: string): string {
	const safeTitle = escapeHtml(title);
	const safeMessage = escapeHtml(message);
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle} — Control UI</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; }
  .card { text-align: center; max-width: 400px; padding: 2rem; }
  h1 { font-size: 1.5rem; margin-bottom: 0.5rem; }
  p { color: #94a3b8; }
</style>
</head>
<body><div class="card"><h1>${safeTitle}</h1><p>${safeMessage}</p></div></body>
</html>`;
}

function escapeHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// Dependency injection for testability
// ---------------------------------------------------------------------------

async function defaultFetchContainer(
	stub: DurableObjectStub,
	request: Request,
	port: number,
): Promise<Response> {
	return stub.fetch(switchPort(request, port));
}

const defaultDeps = {
	fetchContainer: defaultFetchContainer,
};

export type ControlProxyDeps = typeof defaultDeps;
