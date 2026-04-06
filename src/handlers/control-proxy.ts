import { switchPort } from "@cloudflare/containers";
import type { Context } from "hono";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

const GATEWAY_PORT = 18789;

/**
 * Headers safe to forward from the container response to the browser.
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
 * Proxies requests to the OpenClaw gateway's Control UI running inside a
 * named persistent container ("control").
 *
 * The container is started on first access via stub.start() with OPENCLAW_MODE=gateway.
 * Subsequent requests reuse the same named DO instance — no KV tracking needed.
 *
 * Security: Auth headers stripped before forwarding (Invariant #1). Response
 * headers allowlisted to prevent cookie injection. PII scrubbing intentionally
 * skipped — operator UI behind BOARD_AUTH_TOKEN.
 */
/** Force-restart the control container (picks up new image). */
export async function handleControlRestart(c: Context<{ Bindings: Env }>): Promise<Response> {
	const id = c.env.CONTAINERS.idFromName("control");
	const stub = c.env.CONTAINERS.get(id) as unknown as {
		destroy: () => Promise<void>;
	};
	try {
		await stub.destroy();
	} catch (err) {
		console.error("[control-restart] destroy failed:", err);
	}
	return c.redirect("/control", 302);
}

export async function handleControlProxy(
	c: Context<{ Bindings: Env }>,
	deps = defaultDeps,
): Promise<Response> {
	const auditLogger = new AuditLogger(c.env.DB);
	const userId = c.get("userId") ?? "board_auth";

	try {
		// Named container — deterministic DO, no KV tracking needed
		const id = c.env.CONTAINERS.idFromName("control");
		const stub = c.env.CONTAINERS.get(id);

		// Start the container in gateway mode.
		// start() with portToCheck:33 ensures the entrypoint is running.
		// The gateway on 18789 takes longer — fetch() retries handle the gap.
		const workerBaseUrl = c.env.WORKER_URL.replace(/\/$/, "");
		const envVars: Record<string, string> = {
			OPENCLAW_MODE: "gateway",
			OPENCLAW_HOME: "/root/.openclaw",
			WORKER_URL: workerBaseUrl,
			SANDBOX_AUTH_TOKEN: c.env.SANDBOX_AUTH_TOKEN,
			OPENAI_API_KEY: c.env.SANDBOX_AUTH_TOKEN,
			OPENAI_BASE_URL: `${workerBaseUrl}/api/sandbox/llm`,
			MCP_SERVER_URL: `${workerBaseUrl}/api/mcp`,
			SESSION_ID: "control",
		};
		// Pass R2 credentials for FUSE mount + diagnostic log upload
		if (c.env.CF_ACCOUNT_ID) envVars.CF_ACCOUNT_ID = c.env.CF_ACCOUNT_ID;
		const r2Key = (c.env as Record<string, unknown>).R2_ACCESS_KEY_ID as string | undefined;
		const r2Secret = (c.env as Record<string, unknown>).R2_SECRET_ACCESS_KEY as string | undefined;
		if (r2Key) envVars.AWS_ACCESS_KEY_ID = r2Key;
		if (r2Secret) envVars.AWS_SECRET_ACCESS_KEY = r2Secret;

		await deps.startContainer(stub, {
			envVars,
			enableInternet: true,
		});

		// Strip browser auth, inject trusted-proxy identity (Invariant #1)
		// trusted-proxy mode: x-forwarded-user satisfies WebSocket + HTTP auth per OC docs
		const sanitizedHeaders = new Headers(c.req.raw.headers);
		sanitizedHeaders.delete("Authorization");
		sanitizedHeaders.delete("Cookie");
		sanitizedHeaders.set("x-forwarded-user", userId);
		sanitizedHeaders.set(
			"x-openclaw-scopes",
			"operator.read,operator.write,operator.admin,operator.approvals,operator.pairing",
		);
		const proxyReq = new Request(c.req.url, {
			method: c.req.method,
			headers: sanitizedHeaders,
			body: c.req.raw.body,
		});

		// WebSocket upgrade — forward directly, return response as-is.
		// Any header filtering or body reading breaks the 101 handshake.
		const isUpgrade = c.req.header("Upgrade")?.toLowerCase() === "websocket";
		if (isUpgrade) {
			const wsResp = await deps.fetchContainer(stub, proxyReq, GATEWAY_PORT);
			return wsResp;
		}

		// Forward to gateway. If it returns a startup error (500 with "not listening"),
		// return a loading page that auto-refreshes — avoids Worker CPU timeout.
		const RETRYABLE = ["not listening", "not running", "Network connection", "Failed to start"];
		let resp: Response;
		try {
			resp = await deps.fetchContainer(stub, proxyReq, GATEWAY_PORT);
		} catch (fetchErr) {
			const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
			if (RETRYABLE.some((p) => msg.includes(p))) {
				return c.html(renderLoadingPage(), 503);
			}
			throw fetchErr;
		}

		// SDK returns startup errors as 500 Response (not thrown exception)
		if (resp.status === 500) {
			const body = await resp.text();
			if (RETRYABLE.some((p) => body.includes(p))) {
				return c.html(renderLoadingPage(), 503);
			}
			// Non-retryable 500 — pass through
			resp = new Response(body, { status: 500, headers: resp.headers });
		}

		// Capture response body for diagnostics
		const url = new URL(c.req.url);
		let diagBody = "";
		if (!resp.ok || url.pathname.includes("control-ui-config")) {
			const cloned = resp.clone();
			diagBody = (await cloned.text()).slice(0, 2000);
		}

		// Audit (best-effort, non-blocking)
		auditLogger.logBestEffort({
			request_id: crypto.randomUUID(),
			action: "control_proxy",
			actor: userId,
			details: JSON.stringify({
				method: c.req.method,
				path: url.pathname,
				status: resp.status,
				...(diagBody ? { responseBody: diagBody } : {}),
			}),
		});

		// Filter response headers
		const ct = resp.headers.get("content-type") || "";
		if (ct.includes("text/html")) {
			const html = await resp.text();
			return new Response(html, {
				status: resp.status,
				headers: filterResponseHeaders(resp.headers),
			});
		}

		return new Response(resp.body, {
			status: resp.status,
			headers: filterResponseHeaders(resp.headers),
		});
	} catch (err) {
		console.error("[control-proxy] failed:", err);

		auditLogger.logBestEffort({
			request_id: crypto.randomUUID(),
			action: "control_proxy_error",
			actor: userId,
			details: JSON.stringify({
				error: err instanceof Error ? err.message : String(err),
			}),
		});

		return c.html(
			renderStatusPage(
				"Container Unreachable",
				"The control container failed to start. Check Worker logs.",
			),
			502,
		);
	}
}

function filterResponseHeaders(headers: Headers): Headers {
	const filtered = new Headers();
	for (const [key, value] of headers.entries()) {
		if (RESPONSE_HEADER_ALLOWLIST.has(key.toLowerCase())) {
			filtered.set(key, value);
		}
	}
	return filtered;
}

/** Loading page with auto-refresh — returned while gateway is starting up. */
function renderLoadingPage(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="5">
<title>Starting Control UI...</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; }
  .card { text-align: center; max-width: 400px; padding: 2rem; }
  h1 { font-size: 1.5rem; margin-bottom: 0.5rem; }
  p { color: #94a3b8; }
  .spinner { display: inline-block; width: 24px; height: 24px; border: 3px solid #334155; border-top-color: #60a5fa; border-radius: 50%; animation: spin 0.8s linear infinite; margin-bottom: 1rem; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body><div class="card"><div class="spinner"></div><h1>Starting Control UI</h1><p>The gateway is initializing. This page will refresh automatically.</p></div></body>
</html>`;
}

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

interface ContainerStartOptions {
	envVars: Record<string, string>;
	enableInternet: boolean;
}

interface ContainerWaitOptions {
	portToCheck?: number;
}

/** Health check port — the entrypoint's node HTTP server on port 33. */
const HEALTH_CHECK_PORT = 33;

async function defaultStartContainer(
	stub: DurableObjectStub,
	options: ContainerStartOptions,
): Promise<void> {
	await (
		stub as unknown as {
			start: (opts: ContainerStartOptions, wait: ContainerWaitOptions) => Promise<void>;
		}
	).start(options, { portToCheck: HEALTH_CHECK_PORT });
}

async function defaultFetchContainer(
	stub: DurableObjectStub,
	request: Request,
	port: number,
): Promise<Response> {
	return stub.fetch(switchPort(request, port));
}

const defaultDeps = {
	startContainer: defaultStartContainer,
	fetchContainer: defaultFetchContainer,
};

export type ControlProxyDeps = typeof defaultDeps;
