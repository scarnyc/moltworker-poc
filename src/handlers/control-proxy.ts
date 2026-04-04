import { switchPort } from "@cloudflare/containers";
import type { Context } from "hono";
import { ACTIVE_CONTAINER_KV_KEY } from "../container/openclaw-container";
import type { Env } from "../types";

const GATEWAY_PORT = 18789;

/**
 * Proxies requests to the OpenClaw gateway's Control UI running inside the container.
 *
 * Flow: strip /control prefix → get DO stub from KV-tracked ID → switchPort to
 * gateway port → inject <base href> for HTML responses so relative asset paths
 * resolve correctly under the /control/ prefix.
 *
 * WebSocket upgrades are handled automatically by the Container SDK's fetch().
 */
export async function handleControlProxy(
	c: Context<{ Bindings: Env }>,
	deps = defaultDeps,
): Promise<Response> {
	// 1. Look up active container DO ID
	const doId = await c.env.KV.get(ACTIVE_CONTAINER_KV_KEY);
	if (!doId) {
		return c.html(
			renderStatusPage("No Active Container", "Start a session to launch the OpenClaw agent."),
			503,
		);
	}

	// 2. Get DO stub from stored ID
	const id = c.env.CONTAINERS.idFromString(doId);
	const stub = c.env.CONTAINERS.get(id);

	// 3. Rewrite path: /control/foo → /foo, /control → /
	const url = new URL(c.req.url);
	url.pathname = url.pathname.replace(/^\/control\/?/, "/") || "/";

	// 4. Forward to container gateway via switchPort
	const proxyReq = new Request(url.toString(), c.req.raw);
	try {
		const resp = await deps.fetchContainer(stub, proxyReq, GATEWAY_PORT);

		// 5. Inject <base href> for HTML responses (best-effort for relative asset paths)
		const ct = resp.headers.get("content-type") || "";
		if (ct.includes("text/html")) {
			let html = await resp.text();
			if (html.includes("<head>") && !html.includes("<base ")) {
				html = html.replace("<head>", '<head><base href="/control/">');
			}
			return c.html(html, resp.status as 200);
		}
		return resp;
	} catch (err) {
		// Container likely stopped — clean up stale KV entry
		console.error("[control-proxy] stub.fetch failed:", err);
		try {
			await c.env.KV.delete(ACTIVE_CONTAINER_KV_KEY);
		} catch {
			/* non-fatal */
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

/** Renders a minimal styled status page for error states. */
function renderStatusPage(title: string, message: string): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Control UI</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; }
  .card { text-align: center; max-width: 400px; padding: 2rem; }
  h1 { font-size: 1.5rem; margin-bottom: 0.5rem; }
  p { color: #94a3b8; }
</style>
</head>
<body><div class="card"><h1>${title}</h1><p>${message}</p></div></body>
</html>`;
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
