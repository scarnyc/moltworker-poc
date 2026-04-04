import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { boardAuth } from "../../src/middleware/board-auth";
import type { Env } from "../../src/types";

function createTestApp() {
	const app = new Hono<{ Bindings: Env }>();

	app.use("/board/*", boardAuth());
	app.get("/board", (c) => c.html("<h1>Board</h1>"));
	app.get("/board/api/tasks", (c) => c.json({ tasks: [] }));

	return app;
}

const testEnv = {
	BOARD_AUTH_TOKEN: "test-board-token-123",
} as unknown as Env;

describe("Board Auth Middleware", () => {
	it("allows request with valid Bearer token", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board", {
				headers: { Authorization: "Bearer test-board-token-123" },
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
	});

	it("allows request with valid query param token and sets cookie", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board?token=test-board-token-123"),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const setCookie = res.headers.get("set-cookie");
		expect(setCookie).toContain("board_session=test-board-token-123");
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("Secure");
		expect(setCookie).toContain("SameSite=Strict");
		expect(setCookie).toContain("Path=/board");
	});

	it("allows request with valid cookie", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board", {
				headers: { Cookie: "board_session=test-board-token-123" },
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
	});

	it("rejects request with no token, cookie, or header", async () => {
		const app = createTestApp();
		const res = await app.request(new Request("http://localhost/board"), undefined, testEnv);
		expect(res.status).toBe(401);
	});

	it("rejects request with wrong Bearer token", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board", {
				headers: { Authorization: "Bearer wrong-token" },
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(401);
	});

	it("rejects request with wrong cookie", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board", {
				headers: { Cookie: "board_session=wrong-token" },
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(401);
	});

	it("rejects request with wrong query param token", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board?token=wrong-token"),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(401);
	});

	it("returns 503 when BOARD_AUTH_TOKEN is not configured", async () => {
		const app = createTestApp();
		const envNoToken = {} as unknown as Env;
		const res = await app.request(
			new Request("http://localhost/board", {
				headers: { Authorization: "Bearer anything" },
			}),
			undefined,
			envNoToken,
		);
		expect(res.status).toBe(503);
	});

	it("prefers Bearer header over cookie", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board", {
				headers: {
					Authorization: "Bearer test-board-token-123",
					Cookie: "board_session=wrong-token",
				},
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
	});

	it("rejects non-Bearer auth schemes", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board", {
				headers: { Authorization: "Basic test-board-token-123" },
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(401);
	});

	it("protects API sub-routes", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board/api/tasks"),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(401);
	});

	it("does not leak token details in error response", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board", {
				headers: { Authorization: "Bearer wrong" },
			}),
			undefined,
			testEnv,
		);
		const body = await res.json();
		expect(JSON.stringify(body)).not.toContain("test-board-token-123");
		expect(JSON.stringify(body)).not.toContain("wrong");
	});
});

describe("Board Auth Middleware — parameterized options", () => {
	function createControlApp() {
		const app = new Hono<{ Bindings: Env }>();

		app.use("/control/*", boardAuth({ cookieName: "control_session", cookiePath: "/control" }));
		app.get("/control", (c) => c.html("<h1>Control</h1>"));
		app.get("/control/api/data", (c) => c.json({ data: [] }));

		return app;
	}

	it("sets custom cookie name and path on query param auth", async () => {
		const app = createControlApp();
		const res = await app.request(
			new Request("http://localhost/control?token=test-board-token-123"),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const setCookie = res.headers.get("set-cookie");
		expect(setCookie).toContain("control_session=test-board-token-123");
		expect(setCookie).toContain("Path=/control");
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("Secure");
		expect(setCookie).toContain("SameSite=Strict");
	});

	it("accepts request with custom cookie name", async () => {
		const app = createControlApp();
		const res = await app.request(
			new Request("http://localhost/control", {
				headers: { Cookie: "control_session=test-board-token-123" },
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
	});

	it("rejects board_session cookie when middleware expects control_session", async () => {
		const app = createControlApp();
		const res = await app.request(
			new Request("http://localhost/control", {
				headers: { Cookie: "board_session=test-board-token-123" },
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(401);
	});

	it("backward compatibility — boardAuth() with no args uses board_session and /board", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/board?token=test-board-token-123"),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(200);
		const setCookie = res.headers.get("set-cookie");
		expect(setCookie).toContain("board_session=test-board-token-123");
		expect(setCookie).toContain("Path=/board");
	});
});
