import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ControlProxyDeps } from "../../src/handlers/control-proxy";
import { handleControlProxy } from "../../src/handlers/control-proxy";
import { boardAuth } from "../../src/middleware/board-auth";
import type { Env } from "../../src/types";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const AUTH_TOKEN = "test-control-token";

function makeEnv(overrides: {
	kvGet?: string | null;
}): Env {
	return {
		BOARD_AUTH_TOKEN: AUTH_TOKEN,
		KV: {
			get: vi.fn().mockResolvedValue(overrides.kvGet ?? null),
			put: vi.fn().mockResolvedValue(undefined),
			delete: vi.fn().mockResolvedValue(undefined),
		},
		CONTAINERS: {
			idFromString: vi.fn().mockReturnValue({ toString: () => "stub-id" }),
			get: vi.fn().mockReturnValue({ fetch: vi.fn() }),
		},
	} as unknown as Env;
}

function makeDeps(fetchResult: Response | Error): ControlProxyDeps {
	return {
		fetchContainer:
			fetchResult instanceof Error
				? vi.fn().mockRejectedValue(fetchResult)
				: vi.fn().mockResolvedValue(fetchResult),
	};
}

function createTestApp(env: Env, deps: ControlProxyDeps) {
	const app = new Hono<{ Bindings: Env }>();
	const auth = boardAuth({ cookieName: "control_session", cookiePath: "/control" });
	app.get("/control", auth, (c) => handleControlProxy(c, deps));
	app.all("/control/*", auth, (c) => handleControlProxy(c, deps));
	return { app, env };
}

function authedRequest(path: string, method = "GET"): Request {
	return new Request(`http://localhost${path}`, {
		method,
		headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
	});
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Control UI Proxy", () => {
	describe("auth", () => {
		it("returns 401 without auth token", async () => {
			const env = makeEnv({});
			const deps = makeDeps(new Response("ok"));
			const { app } = createTestApp(env, deps);

			const res = await app.request(new Request("http://localhost/control"), undefined, env);
			expect(res.status).toBe(401);
		});

		it("sets control_session cookie on query param auth", async () => {
			const env = makeEnv({ kvGet: null });
			const deps = makeDeps(new Response("ok"));
			const { app } = createTestApp(env, deps);

			const res = await app.request(
				new Request(`http://localhost/control?token=${AUTH_TOKEN}`),
				undefined,
				env,
			);
			// Should authenticate (503 = no container, but auth passed)
			expect(res.status).toBe(503);
			const setCookie = res.headers.get("set-cookie");
			expect(setCookie).toContain("control_session=");
			expect(setCookie).toContain("Path=/control");
		});
	});

	describe("no active container", () => {
		it("returns 503 when KV has no active container", async () => {
			const env = makeEnv({ kvGet: null });
			const deps = makeDeps(new Response("ok"));
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			expect(res.status).toBe(503);
			const html = await res.text();
			expect(html).toContain("No Active Container");
		});
	});

	describe("path rewriting", () => {
		it("rewrites /control to /", async () => {
			const env = makeEnv({ kvGet: "do-123" });
			const fetchFn = vi.fn().mockResolvedValue(
				new Response("ok", {
					headers: { "content-type": "application/json" },
				}),
			);
			const deps: ControlProxyDeps = { fetchContainer: fetchFn };
			const { app } = createTestApp(env, deps);

			await app.request(authedRequest("/control"), undefined, env);

			const proxiedReq = fetchFn.mock.calls[0][1] as Request;
			expect(new URL(proxiedReq.url).pathname).toBe("/");
		});

		it("rewrites /control/dashboard to /dashboard", async () => {
			const env = makeEnv({ kvGet: "do-123" });
			const fetchFn = vi.fn().mockResolvedValue(
				new Response("ok", {
					headers: { "content-type": "application/json" },
				}),
			);
			const deps: ControlProxyDeps = { fetchContainer: fetchFn };
			const { app } = createTestApp(env, deps);

			await app.request(authedRequest("/control/dashboard"), undefined, env);

			const proxiedReq = fetchFn.mock.calls[0][1] as Request;
			expect(new URL(proxiedReq.url).pathname).toBe("/dashboard");
		});

		it("rewrites /control/a/b/c to /a/b/c", async () => {
			const env = makeEnv({ kvGet: "do-123" });
			const fetchFn = vi.fn().mockResolvedValue(
				new Response("ok", {
					headers: { "content-type": "application/json" },
				}),
			);
			const deps: ControlProxyDeps = { fetchContainer: fetchFn };
			const { app } = createTestApp(env, deps);

			await app.request(authedRequest("/control/a/b/c"), undefined, env);

			const proxiedReq = fetchFn.mock.calls[0][1] as Request;
			expect(new URL(proxiedReq.url).pathname).toBe("/a/b/c");
		});
	});

	describe("response handling", () => {
		it("injects <base href> in HTML responses", async () => {
			const env = makeEnv({ kvGet: "do-123" });
			const htmlBody =
				"<!DOCTYPE html><html><head><title>Control</title></head><body>UI</body></html>";
			const deps = makeDeps(
				new Response(htmlBody, {
					headers: { "content-type": "text/html; charset=utf-8" },
				}),
			);
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			expect(res.status).toBe(200);
			const html = await res.text();
			expect(html).toContain('<base href="/control/">');
			expect(html).toContain("<title>Control</title>");
		});

		it("does not double-inject <base href> if already present", async () => {
			const env = makeEnv({ kvGet: "do-123" });
			const htmlBody =
				'<!DOCTYPE html><html><head><base href="/"><title>UI</title></head><body></body></html>';
			const deps = makeDeps(
				new Response(htmlBody, {
					headers: { "content-type": "text/html" },
				}),
			);
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			const html = await res.text();
			expect(html).not.toContain('<base href="/control/">');
			expect(html).toContain('<base href="/">');
		});

		it("passes through JSON responses unchanged", async () => {
			const env = makeEnv({ kvGet: "do-123" });
			const deps = makeDeps(
				new Response('{"status":"ok"}', {
					headers: { "content-type": "application/json" },
				}),
			);
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control/api/status"), undefined, env);
			expect(res.status).toBe(200);
			expect(await res.text()).toBe('{"status":"ok"}');
		});

		it("passes through CSS responses unchanged", async () => {
			const env = makeEnv({ kvGet: "do-123" });
			const deps = makeDeps(
				new Response("body { color: red; }", {
					headers: { "content-type": "text/css" },
				}),
			);
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control/style.css"), undefined, env);
			expect(await res.text()).toBe("body { color: red; }");
		});
	});

	describe("container errors", () => {
		it("returns 502 and cleans up KV when stub.fetch fails", async () => {
			const env = makeEnv({ kvGet: "do-dead" });
			const deps = makeDeps(new Error("Container not running"));
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			expect(res.status).toBe(502);
			const html = await res.text();
			expect(html).toContain("Container Unreachable");

			// Stale KV entry should be deleted
			expect(env.KV.delete).toHaveBeenCalledWith("active-container-id");
		});
	});

	describe("DO stub resolution", () => {
		it("calls idFromString and get with the KV value", async () => {
			const env = makeEnv({ kvGet: "abc-do-id-123" });
			const deps = makeDeps(
				new Response("ok", {
					headers: { "content-type": "application/json" },
				}),
			);
			const { app } = createTestApp(env, deps);

			await app.request(authedRequest("/control"), undefined, env);

			expect(env.CONTAINERS.idFromString).toHaveBeenCalledWith("abc-do-id-123");
			expect(env.CONTAINERS.get).toHaveBeenCalled();
		});

		it("passes gateway port 18789 to fetchContainer", async () => {
			const env = makeEnv({ kvGet: "do-123" });
			const fetchFn = vi.fn().mockResolvedValue(
				new Response("ok", {
					headers: { "content-type": "application/json" },
				}),
			);
			const deps: ControlProxyDeps = { fetchContainer: fetchFn };
			const { app } = createTestApp(env, deps);

			await app.request(authedRequest("/control"), undefined, env);

			expect(fetchFn).toHaveBeenCalledWith(
				expect.anything(), // stub
				expect.any(Request),
				18789,
			);
		});
	});
});
