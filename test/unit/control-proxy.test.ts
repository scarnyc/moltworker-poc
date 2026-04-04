import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { ACTIVE_CONTAINER_KV_KEY } from "../../src/container/openclaw-container";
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
	kvGetError?: boolean;
	kvDeleteError?: boolean;
}): Env {
	const kvGet = overrides.kvGetError
		? vi.fn().mockRejectedValue(new Error("KV unavailable"))
		: vi.fn().mockResolvedValue(overrides.kvGet ?? null);

	const kvDelete = overrides.kvDeleteError
		? vi.fn().mockRejectedValue(new Error("KV delete failed"))
		: vi.fn().mockResolvedValue(undefined);

	return {
		BOARD_AUTH_TOKEN: AUTH_TOKEN,
		DB: {
			prepare: vi.fn().mockReturnValue({
				bind: vi.fn().mockReturnValue({
					first: vi.fn().mockResolvedValue(null),
				}),
			}),
			batch: vi
				.fn()
				.mockResolvedValue([{ results: [{ prev_hash: "GENESIS" }] }, { success: true }]),
		},
		KV: {
			get: kvGet,
			put: vi.fn().mockResolvedValue(undefined),
			delete: kvDelete,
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

function authedRequest(path: string, init?: RequestInit): Request {
	return new Request(`http://localhost${path}`, {
		method: "GET",
		...init,
		headers: { Authorization: `Bearer ${AUTH_TOKEN}`, ...(init?.headers ?? {}) },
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

		it("returns 503 when KV.get fails", async () => {
			const env = makeEnv({ kvGetError: true });
			const deps = makeDeps(new Response("ok"));
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			expect(res.status).toBe(503);
			const html = await res.text();
			expect(html).toContain("Service Unavailable");
		});
	});

	describe("path rewriting", () => {
		it("rewrites /control to /", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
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
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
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
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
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

		it("preserves query string parameters", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const fetchFn = vi.fn().mockResolvedValue(
				new Response("ok", {
					headers: { "content-type": "application/json" },
				}),
			);
			const deps: ControlProxyDeps = { fetchContainer: fetchFn };
			const { app } = createTestApp(env, deps);

			await app.request(authedRequest("/control/api/data?page=2&sort=asc"), undefined, env);

			const proxiedReq = fetchFn.mock.calls[0][1] as Request;
			const proxiedUrl = new URL(proxiedReq.url);
			expect(proxiedUrl.pathname).toBe("/api/data");
			expect(proxiedUrl.searchParams.get("page")).toBe("2");
			expect(proxiedUrl.searchParams.get("sort")).toBe("asc");
		});
	});

	describe("HTTP methods", () => {
		it("forwards POST with body", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const fetchFn = vi.fn().mockResolvedValue(
				new Response('{"ok":true}', {
					headers: { "content-type": "application/json" },
				}),
			);
			const deps: ControlProxyDeps = { fetchContainer: fetchFn };
			const { app } = createTestApp(env, deps);

			const body = JSON.stringify({ action: "restart" });
			await app.request(
				authedRequest("/control/api/action", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body,
				}),
				undefined,
				env,
			);

			const proxiedReq = fetchFn.mock.calls[0][1] as Request;
			expect(proxiedReq.method).toBe("POST");
		});

		it("forwards DELETE requests", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const fetchFn = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
			const deps: ControlProxyDeps = { fetchContainer: fetchFn };
			const { app } = createTestApp(env, deps);

			const res = await app.request(
				authedRequest("/control/api/item/1", { method: "DELETE" }),
				undefined,
				env,
			);
			expect(res.status).toBe(204);
			const proxiedReq = fetchFn.mock.calls[0][1] as Request;
			expect(proxiedReq.method).toBe("DELETE");
		});
	});

	describe("response handling", () => {
		it("injects <base href> in successful HTML responses", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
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
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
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

		it("does not inject <base href> in HTML without <head> tag", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const htmlBody = "<html><body>Fragment</body></html>";
			const deps = makeDeps(
				new Response(htmlBody, {
					headers: { "content-type": "text/html" },
				}),
			);
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			const html = await res.text();
			expect(html).not.toContain("<base ");
			expect(html).toContain("Fragment");
		});

		it("does not inject <base href> in error HTML responses", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const htmlBody =
				"<!DOCTYPE html><html><head><title>Error</title></head><body>500</body></html>";
			const deps = makeDeps(
				new Response(htmlBody, {
					status: 500,
					headers: { "content-type": "text/html" },
				}),
			);
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			expect(res.status).toBe(500);
			const html = await res.text();
			expect(html).not.toContain('<base href="/control/">');
		});

		it("preserves allowlisted headers and strips others on HTML responses", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const deps = makeDeps(
				new Response("<html><head></head><body></body></html>", {
					headers: {
						"content-type": "text/html",
						"cache-control": "max-age=300",
						"x-custom": "should-be-stripped",
					},
				}),
			);
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			expect(res.headers.get("cache-control")).toBe("max-age=300");
			expect(res.headers.get("x-custom")).toBeNull();
		});

		it("passes through JSON responses unchanged", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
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
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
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
			const env = makeEnv({ kvGet: "d0dead00" });
			const deps = makeDeps(new Error("Container not running"));
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			expect(res.status).toBe(502);
			const html = await res.text();
			expect(html).toContain("Container Unreachable");

			// Stale KV entry should be deleted
			expect(env.KV.delete).toHaveBeenCalledWith(ACTIVE_CONTAINER_KV_KEY);
		});

		it("returns 502 even when KV.delete fails", async () => {
			const env = makeEnv({ kvGet: "d0dead00", kvDeleteError: true });
			const deps = makeDeps(new Error("Container not running"));
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			expect(res.status).toBe(502);
			const html = await res.text();
			expect(html).toContain("Container Unreachable");
		});

		it("returns 502 when idFromString throws on valid-format but invalid DO ID", async () => {
			const env = makeEnv({ kvGet: "deadbeef" });
			(env.CONTAINERS.idFromString as ReturnType<typeof vi.fn>).mockImplementation(() => {
				throw new Error("Invalid Durable Object ID");
			});
			const deps = makeDeps(new Response("ok"));
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			expect(res.status).toBe(502);
			expect(env.KV.delete).toHaveBeenCalledWith(ACTIVE_CONTAINER_KV_KEY);
		});
	});

	describe("DO stub resolution", () => {
		it("calls idFromString and get with the KV value", async () => {
			const env = makeEnv({ kvGet: "abcdef0123456789" });
			const deps = makeDeps(
				new Response("ok", {
					headers: { "content-type": "application/json" },
				}),
			);
			const { app } = createTestApp(env, deps);

			await app.request(authedRequest("/control"), undefined, env);

			expect(env.CONTAINERS.idFromString).toHaveBeenCalledWith("abcdef0123456789");
			expect(env.CONTAINERS.get).toHaveBeenCalled();
		});

		it("passes gateway port 18789 to fetchContainer", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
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

	describe("security", () => {
		it("strips Authorization header before forwarding to container", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const fetchFn = vi
				.fn()
				.mockResolvedValue(new Response("ok", { headers: { "content-type": "application/json" } }));
			const deps: ControlProxyDeps = { fetchContainer: fetchFn };
			const { app } = createTestApp(env, deps);

			await app.request(authedRequest("/control/api"), undefined, env);

			const proxiedReq = fetchFn.mock.calls[0][1] as Request;
			expect(proxiedReq.headers.get("Authorization")).toBeNull();
		});

		it("strips Cookie header before forwarding to container", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const fetchFn = vi
				.fn()
				.mockResolvedValue(new Response("ok", { headers: { "content-type": "application/json" } }));
			const deps: ControlProxyDeps = { fetchContainer: fetchFn };
			const { app } = createTestApp(env, deps);

			await app.request(
				new Request("http://localhost/control/api", {
					headers: {
						Authorization: `Bearer ${AUTH_TOKEN}`,
						Cookie: `control_session=${AUTH_TOKEN}`,
					},
				}),
				undefined,
				env,
			);

			const proxiedReq = fetchFn.mock.calls[0][1] as Request;
			expect(proxiedReq.headers.get("Cookie")).toBeNull();
		});

		it("blocks Set-Cookie from container response", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const deps = makeDeps(
				new Response("ok", {
					headers: {
						"content-type": "application/json",
						"set-cookie": "evil=value; Path=/",
					},
				}),
			);
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control/api"), undefined, env);
			expect(res.headers.get("set-cookie")).toBeNull();
		});

		it("blocks Location header from container response", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const deps = makeDeps(
				new Response("", {
					status: 302,
					headers: {
						"content-type": "text/plain",
						Location: "https://evil.com",
					},
				}),
			);
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control/api"), undefined, env);
			expect(res.headers.get("location")).toBeNull();
		});

		it("preserves allowlisted headers from container response", async () => {
			const env = makeEnv({ kvGet: "d0e1f2a3b4" });
			const deps = makeDeps(
				new Response("ok", {
					headers: {
						"content-type": "application/json",
						"cache-control": "max-age=60",
						etag: '"abc123"',
						"x-evil-header": "should-be-stripped",
					},
				}),
			);
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control/api"), undefined, env);
			expect(res.headers.get("content-type")).toBe("application/json");
			expect(res.headers.get("cache-control")).toBe("max-age=60");
			expect(res.headers.get("etag")).toBe('"abc123"');
			expect(res.headers.get("x-evil-header")).toBeNull();
		});

		it("rejects non-hex DO ID from KV", async () => {
			const env = makeEnv({ kvGet: "not-valid-hex!" });
			const deps = makeDeps(new Response("ok"));
			const { app } = createTestApp(env, deps);

			const res = await app.request(authedRequest("/control"), undefined, env);
			expect(res.status).toBe(502);
			// Should NOT reach idFromString
			expect(env.CONTAINERS.idFromString).not.toHaveBeenCalled();
		});
	});
});
