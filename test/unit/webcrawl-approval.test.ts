import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
	type WebcrawlApprovalDeps,
	handleWebcrawlApprovalCheck,
	handleWebcrawlApprovalConsume,
	handleWebcrawlApprovalRequest,
} from "../../src/handlers/webcrawl-approval";

// ---------------------------------------------------------------------------
// Test helpers — DI mocks (vi.mock doesn't work in vitest-pool-workers)
// ---------------------------------------------------------------------------

function makeDb(overrides?: {
	firstResult?: Record<string, unknown> | null;
	runSuccess?: boolean;
}) {
	const runMock = vi.fn().mockResolvedValue({ success: overrides?.runSuccess ?? true });
	const firstMock = vi.fn().mockResolvedValue(overrides?.firstResult ?? null);
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				run: runMock,
				first: firstMock,
			}),
			first: vi.fn().mockResolvedValue(null), // AuditLogger.fetchPrevHash
		}),
		batch: vi.fn().mockResolvedValue([{ success: true }]),
		_runMock: runMock,
		_firstMock: firstMock,
	};
}

interface TestEnv {
	DB: D1Database;
	TELEGRAM_BOT_TOKEN: string;
	TELEGRAM_CHAT_ID: string;
}

function createTestEnv(dbOverrides?: Parameters<typeof makeDb>[0]): TestEnv {
	return {
		DB: makeDb(dbOverrides) as unknown as D1Database,
		TELEGRAM_BOT_TOKEN: "test-bot-token",
		TELEGRAM_CHAT_ID: "12345",
	};
}

function createMockDeps(overrides?: Partial<WebcrawlApprovalDeps>): WebcrawlApprovalDeps {
	return {
		createAuditLogger: vi.fn().mockReturnValue({
			log: vi.fn().mockResolvedValue(undefined),
			logBestEffort: vi.fn().mockResolvedValue(undefined),
		}),
		requestConfirmationFn: vi.fn().mockResolvedValue({
			status: "pending",
			confirmationId: "conf-0123456789abcdef",
		}),
		pollConfirmationFn: vi.fn().mockResolvedValue({ status: "approved" }),
		validateBrowserUrlFn: vi.fn(), // no-op by default (valid URL)
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------

function makeApp(deps?: WebcrawlApprovalDeps) {
	const app = new Hono<{ Bindings: TestEnv }>();
	app.post("/request-approval", (c) => handleWebcrawlApprovalRequest(c as never, deps));
	app.get("/check-approval", (c) => handleWebcrawlApprovalCheck(c as never, deps));
	app.post("/consume-approval", (c) => handleWebcrawlApprovalConsume(c as never, deps));
	return app;
}

async function postRequest(app: ReturnType<typeof makeApp>, env: TestEnv, body: unknown) {
	return app.request(
		"/request-approval",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		},
		env,
	);
}

async function getCheck(app: ReturnType<typeof makeApp>, env: TestEnv, id: string) {
	return app.request(`/check-approval?id=${id}`, { method: "GET" }, env);
}

// ---------------------------------------------------------------------------
// Tests: POST /request-approval
// ---------------------------------------------------------------------------

describe("handleWebcrawlApprovalRequest", () => {
	it("rejects invalid JSON body", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await app.request(
			"/request-approval",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "not-json",
			},
			env,
		);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toContain("Invalid JSON");
	});

	it("rejects missing url field", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, { sessionId: "test-session" });
		expect(res.status).toBe(400);
	});

	it("rejects invalid URL format", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			url: "not-a-url",
			sessionId: "test-session",
		});
		expect(res.status).toBe(400);
	});

	it("rejects missing sessionId field", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, { url: "https://example.com" });
		expect(res.status).toBe(400);
	});

	it("rejects sessionId with invalid characters (path traversal prevention)", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			url: "https://example.com",
			sessionId: "test/../../../etc/passwd",
		});
		expect(res.status).toBe(400);
	});

	it("returns 400 for SSRF URL (localhost)", async () => {
		const deps = createMockDeps({
			validateBrowserUrlFn: vi.fn().mockImplementation(() => {
				throw new Error("SSRF blocked: private IP");
			}),
		});
		const app = makeApp(deps);
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			url: "https://localhost:8080/admin",
			sessionId: "test-session",
		});
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toContain("SSRF");
	});

	it("returns 400 for SSRF URL (10.x private range)", async () => {
		const deps = createMockDeps({
			validateBrowserUrlFn: vi.fn().mockImplementation(() => {
				throw new Error("SSRF blocked: private IP 10.0.0.1");
			}),
		});
		const app = makeApp(deps);
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			url: "https://10.0.0.1/internal",
			sessionId: "test-session",
		});
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toContain("SSRF");
	});

	it("returns 400 for SSRF URL (169.254 metadata)", async () => {
		const deps = createMockDeps({
			validateBrowserUrlFn: vi.fn().mockImplementation(() => {
				throw new Error("SSRF blocked: metadata endpoint");
			}),
		});
		const app = makeApp(deps);
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			url: "https://169.254.169.254/latest/meta-data/",
			sessionId: "test-session",
		});
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toContain("SSRF");
	});

	it("calls audit logger and requestConfirmation on valid URL (DI)", async () => {
		const deps = createMockDeps();
		const app = makeApp(deps);
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			url: "https://example.com/page",
			sessionId: "test-session",
			mode: "css_selector",
		});
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.confirmationId).toBe("conf-0123456789abcdef");
		expect(data.status).toBe("pending");
		// Audit logger was called (Invariant #2)
		const auditLogger = (deps.createAuditLogger as ReturnType<typeof vi.fn>).mock.results[0].value;
		expect(auditLogger.logBestEffort).toHaveBeenCalledOnce();
		// requestConfirmation was called with correct toolName
		expect(deps.requestConfirmationFn).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				toolName: "container_web_crawl",
				args: { url: "https://example.com/page", mode: "css_selector" },
			}),
		);
	});

	it("defaults mode to 'markdown' when not provided", async () => {
		const deps = createMockDeps();
		const app = makeApp(deps);
		const env = createTestEnv();
		await postRequest(app, env, {
			url: "https://example.com",
			sessionId: "test-session",
		});
		expect(deps.requestConfirmationFn).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				args: { url: "https://example.com", mode: "markdown" },
			}),
		);
	});

	it("returns 500 when requestConfirmation fails", async () => {
		const deps = createMockDeps({
			requestConfirmationFn: vi.fn().mockRejectedValue(new Error("D1 is down")),
		});
		const app = makeApp(deps);
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			url: "https://example.com",
			sessionId: "test-session",
		});
		expect(res.status).toBe(500);
		const data = await res.json();
		expect(data.error).toContain("D1 is down");
	});

	it("validates URL via validateBrowserUrlFn (DI called)", async () => {
		const deps = createMockDeps();
		const app = makeApp(deps);
		const env = createTestEnv();
		await postRequest(app, env, {
			url: "https://example.com",
			sessionId: "test-session",
		});
		expect(deps.validateBrowserUrlFn).toHaveBeenCalledWith("https://example.com");
	});
});

// ---------------------------------------------------------------------------
// Tests: GET /check-approval
// ---------------------------------------------------------------------------

describe("handleWebcrawlApprovalCheck", () => {
	it("returns 400 for missing id parameter", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await app.request("/check-approval", { method: "GET" }, env);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toContain("Missing");
	});

	it("returns 400 for invalid confirmation ID format", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await getCheck(app, env, "invalid-id");
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toContain("Invalid confirmation ID");
	});

	it("returns 400 for SQL injection attempts in ID", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await getCheck(app, env, "conf-'; DROP TABLE--");
		expect(res.status).toBe(400);
	});

	it("returns 404 for non-existent confirmation", async () => {
		const app = makeApp();
		const env = createTestEnv({ firstResult: null });
		const res = await getCheck(app, env, "conf-0123456789abcdef");
		expect(res.status).toBe(404);
	});

	it("returns 403 when tool_name does not match container_web_crawl", async () => {
		const app = makeApp();
		const env = createTestEnv({
			firstResult: { tool_name: "send_email" },
		});
		const res = await getCheck(app, env, "conf-0123456789abcdef");
		expect(res.status).toBe(403);
		const data = await res.json();
		expect(data.error).toContain("does not belong");
	});

	it("returns status for valid container_web_crawl confirmation (DI)", async () => {
		const deps = createMockDeps({
			pollConfirmationFn: vi.fn().mockResolvedValue({ status: "approved" }),
		});
		const app = makeApp(deps);
		const env = createTestEnv({
			firstResult: { tool_name: "container_web_crawl" },
		});
		const res = await getCheck(app, env, "conf-0123456789abcdef");
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.status).toBe("approved");
	});

	it("returns pending status when confirmation is still pending", async () => {
		const deps = createMockDeps({
			pollConfirmationFn: vi.fn().mockResolvedValue({ status: "pending" }),
		});
		const app = makeApp(deps);
		const env = createTestEnv({
			firstResult: { tool_name: "container_web_crawl" },
		});
		const res = await getCheck(app, env, "conf-0123456789abcdef");
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.status).toBe("pending");
	});

	it("returns 500 when pollConfirmation fails", async () => {
		const deps = createMockDeps({
			pollConfirmationFn: vi.fn().mockRejectedValue(new Error("DB error")),
		});
		const app = makeApp(deps);
		const env = createTestEnv({
			firstResult: { tool_name: "container_web_crawl" },
		});
		const res = await getCheck(app, env, "conf-0123456789abcdef");
		expect(res.status).toBe(500);
		const data = await res.json();
		expect(data.error).toContain("DB error");
	});

	it("returns denied status when user denies approval", async () => {
		const deps = createMockDeps({
			pollConfirmationFn: vi.fn().mockResolvedValue({ status: "denied" }),
		});
		const app = makeApp(deps);
		const env = createTestEnv({
			firstResult: { tool_name: "container_web_crawl" },
		});
		const res = await getCheck(app, env, "conf-0123456789abcdef");
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.status).toBe("denied");
	});

	it("returns 500 when D1 query fails", async () => {
		// Use mock deps with a no-op audit logger so the D1 rejection only hits the tool query
		const noopAuditLogger = { logBestEffort: vi.fn().mockResolvedValue(undefined) };
		const deps = createMockDeps();
		deps.createAuditLogger = vi.fn().mockReturnValue(noopAuditLogger);
		const app = makeApp(deps);
		const mockPrepare = vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				first: vi.fn().mockRejectedValue(new Error("D1 connection error")),
			}),
		});
		const env = createTestEnv();
		env.DB.prepare = mockPrepare;
		const res = await getCheck(app, env, "conf-0123456789abcdef");
		expect(res.status).toBe(500);
		const data = await res.json();
		expect(data.error).toContain("Database error");
	});
});

// ---------------------------------------------------------------------------
// Tests: POST /consume-approval
// ---------------------------------------------------------------------------

describe("handleWebcrawlApprovalConsume", () => {
	it("returns 400 for missing id parameter", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await app.request("/consume-approval", { method: "POST" }, env);
		expect(res.status).toBe(400);
	});

	it("returns 400 for invalid confirmation ID format", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await app.request("/consume-approval?id=invalid", { method: "POST" }, env);
		expect(res.status).toBe(400);
	});

	it("returns ok for valid confirmation ID", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await app.request(
			"/consume-approval?id=conf-0123456789abcdef",
			{ method: "POST" },
			env,
		);
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.ok).toBe(true);
	});

	it("consume SQL includes tool_name guard (cross-tool reuse prevention)", async () => {
		const app = makeApp();
		const mockRun = vi.fn().mockResolvedValue({ success: true });
		const mockBind = vi.fn().mockReturnValue({ run: mockRun });
		const mockPrepare = vi.fn().mockReturnValue({
			bind: mockBind,
			first: vi.fn().mockResolvedValue(null), // AuditLogger.fetchPrevHash
		});
		const env = createTestEnv();
		env.DB.prepare = mockPrepare;
		(env.DB as unknown as { batch: ReturnType<typeof vi.fn> }).batch = vi
			.fn()
			.mockResolvedValue([{ success: true }]);

		const res = await app.request(
			"/consume-approval?id=conf-0123456789abcdef",
			{ method: "POST" },
			env,
		);
		expect(res.status).toBe(200);

		// Find the UPDATE call among prepare calls (audit logger also calls prepare)
		const updateCall = mockPrepare.mock.calls.find(
			(call: unknown[]) => typeof call[0] === "string" && call[0].includes("UPDATE"),
		);
		expect(updateCall).toBeDefined();
		expect(updateCall![0]).toContain("tool_name = 'container_web_crawl'");
		expect(updateCall![0]).toContain("status = 'approved'");
	});
});
