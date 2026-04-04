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
export async function handleControlProxy(
	c: Context<{ Bindings: Env }>,
	deps = defaultDeps,
): Promise<Response> {
	const auditLogger = new AuditLogger(c.env.DB);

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

		// Strip auth headers before forwarding (Invariant #1)
		const sanitizedHeaders = new Headers(c.req.raw.headers);
		sanitizedHeaders.delete("Authorization");
		sanitizedHeaders.delete("Cookie");
		const proxyReq = new Request(c.req.url, {
			method: c.req.method,
			headers: sanitizedHeaders,
			body: c.req.raw.body,
		});

		// Forward to gateway — retry loop handles the gap between
		// port 33 health check passing and gateway binding to 18789.
		// The SDK returns startup errors as 500 Responses (not thrown exceptions),
		// so we check BOTH exceptions AND response status/body for retryable errors.
		const MAX_RETRIES = 15;
		const RETRY_DELAY_MS = 2000;
		const RETRYABLE = ["not listening", "not running", "Network connection", "Failed to start"];
		let resp: Response | undefined;
		let lastErr: unknown;
		for (let i = 0; i < MAX_RETRIES; i++) {
			try {
				const r = await deps.fetchContainer(stub, proxyReq.clone(), GATEWAY_PORT);

				// SDK returns startup errors as 500 with error message body
				if (r.status === 500 && i < MAX_RETRIES - 1) {
					const body = await r.text();
					if (RETRYABLE.some((p) => body.includes(p))) {
						console.log(
							`[control-proxy] Gateway not ready (500: ${body.slice(0, 80)}), retry ${i + 1}/${MAX_RETRIES}...`,
						);
						await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
						continue;
					}
					// Non-retryable 500 — reconstruct response
					resp = new Response(body, { status: 500, headers: r.headers });
					break;
				}
				resp = r;
				break;
			} catch (fetchErr) {
				lastErr = fetchErr;
				const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
				if (i < MAX_RETRIES - 1 && RETRYABLE.some((p) => msg.includes(p))) {
					console.log(
						`[control-proxy] Gateway not ready (throw: ${msg.slice(0, 80)}), retry ${i + 1}/${MAX_RETRIES}...`,
					);
					await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
					continue;
				}
				throw fetchErr;
			}
		}
		if (!resp) throw lastErr ?? new Error("Gateway unreachable after retries");

		// Capture response body for diagnostics on errors
		const url = new URL(c.req.url);
		let diagBody = "";
		if (!resp.ok) {
			const cloned = resp.clone();
			diagBody = (await cloned.text()).slice(0, 2000);
		}

		// Audit (best-effort, non-blocking)
		auditLogger.logBestEffort({
			request_id: crypto.randomUUID(),
			action: "control_proxy",
			actor: "board_auth",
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
			actor: "board_auth",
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
