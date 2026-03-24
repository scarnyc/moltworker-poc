import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type SandboxAuditDeps, handleSandboxAudit } from "../../src/handlers/sandbox-audit";

// ---------------------------------------------------------------------------
// Helpers — dependency injection (vi.mock doesn't work in vitest-pool-workers)
// ---------------------------------------------------------------------------

function makeDb() {
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
				first: vi.fn().mockResolvedValue(null),
			}),
			first: vi.fn().mockResolvedValue(null),
		}),
		batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }]),
	};
}

interface TestEnv {
	DB: D1Database;
}

function createTestEnv(): TestEnv {
	return {
		DB: makeDb() as unknown as D1Database,
	};
}

function createMockAuditLogger() {
	return {
		log: vi.fn().mockResolvedValue(undefined),
		logBestEffort: vi.fn().mockResolvedValue(undefined),
	};
}

function createMockDeps(auditLogger = createMockAuditLogger()): {
	deps: SandboxAuditDeps;
	auditLogger: ReturnType<typeof createMockAuditLogger>;
} {
	return {
		deps: {
			createAuditLogger: vi.fn().mockReturnValue(auditLogger),
		},
		auditLogger,
	};
}

function makeApp(_env: TestEnv, deps: SandboxAuditDeps) {
	const app = new Hono<{ Bindings: TestEnv }>();
	app.post("/audit", (c) => handleSandboxAudit(c as never, deps));
	return app;
}

async function postAudit(
	app: ReturnType<typeof makeApp>,
	env: TestEnv,
	body: unknown,
): Promise<Response> {
	return app.request(
		"/audit",
		{
			method: "POST",
			body: JSON.stringify(body),
			headers: { "Content-Type": "application/json" },
		},
		env,
	);
}

async function postRaw(
	app: ReturnType<typeof makeApp>,
	env: TestEnv,
	rawBody: string,
): Promise<Response> {
	return app.request(
		"/audit",
		{
			method: "POST",
			body: rawBody,
			headers: { "Content-Type": "application/json" },
		},
		env,
	);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleSandboxAudit", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	// -----------------------------------------------------------------------
	// Happy path
	// -----------------------------------------------------------------------

	it("returns 200 and calls AuditLogger.log with container: prefix", async () => {
		const env = createTestEnv();
		const { deps, auditLogger } = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postAudit(app, env, {
			requestId: "req-001",
			action: "tool_call",
			actor: "openclaw",
			details: "Called brave_search",
		});

		expect(res.status).toBe(200);
		const body = (await res.json()) as { ok: boolean };
		expect(body.ok).toBe(true);

		expect(auditLogger.log).toHaveBeenCalledOnce();
		const entry = auditLogger.log.mock.calls[0][0];
		expect(entry.request_id).toBe("req-001");
		expect(entry.action).toBe("container:tool_call");
		expect(entry.actor).toBe("openclaw");
		expect(entry.details).toContain("Called brave_search");
	});

	it("includes sessionId in details when provided", async () => {
		const env = createTestEnv();
		const { deps, auditLogger } = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postAudit(app, env, {
			requestId: "req-002",
			action: "tool_call",
			actor: "openclaw",
			details: "Searched calendar",
			sessionId: "tg-12345-100",
		});

		expect(res.status).toBe(200);
		const entry = auditLogger.log.mock.calls[0][0];
		const parsed = JSON.parse(entry.details);
		expect(parsed.sessionId).toBe("tg-12345-100");
		expect(parsed.details).toContain("Searched calendar");
	});

	// -----------------------------------------------------------------------
	// Details as object
	// -----------------------------------------------------------------------

	it("stringifies details when provided as object", async () => {
		const env = createTestEnv();
		const { deps, auditLogger } = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postAudit(app, env, {
			requestId: "req-003",
			action: "memory_write",
			actor: "openclaw",
			details: { key: "value", nested: { a: 1 } },
		});

		expect(res.status).toBe(200);
		const entry = auditLogger.log.mock.calls[0][0];
		// details should be stringified (possibly wrapped with sessionId)
		expect(entry.details).toContain("value");
		expect(entry.details).toContain("nested");
	});

	// -----------------------------------------------------------------------
	// Validation failures — 400
	// -----------------------------------------------------------------------

	it("returns 400 for missing required fields", async () => {
		const env = createTestEnv();
		const { deps, auditLogger } = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postAudit(app, env, {
			requestId: "req-004",
			// missing action, actor, details
		});

		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toBe("Invalid request body");
		expect(auditLogger.log).not.toHaveBeenCalled();
	});

	it("returns 400 for empty requestId", async () => {
		const env = createTestEnv();
		const { deps, auditLogger } = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postAudit(app, env, {
			requestId: "",
			action: "tool_call",
			actor: "openclaw",
			details: "test",
		});

		expect(res.status).toBe(400);
		expect(auditLogger.log).not.toHaveBeenCalled();
	});

	it("returns 400 for malformed JSON body", async () => {
		const env = createTestEnv();
		const { deps, auditLogger } = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postRaw(app, env, "not valid json {{{");

		expect(res.status).toBe(400);
		expect(auditLogger.log).not.toHaveBeenCalled();
	});

	// -----------------------------------------------------------------------
	// Security — credential filtering (Invariant #1)
	// -----------------------------------------------------------------------

	it("filters credential patterns from details before D1 write", async () => {
		const fakeKey = `sk-${"a".repeat(32)}`;
		const env = createTestEnv();
		const { deps, auditLogger } = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postAudit(app, env, {
			requestId: "req-005",
			action: "tool_result",
			actor: "openclaw",
			details: `Found API key: ${fakeKey}`,
		});

		expect(res.status).toBe(200);
		const entry = auditLogger.log.mock.calls[0][0];
		expect(entry.details).not.toContain(fakeKey);
		expect(entry.details).toContain("[REDACTED]");
	});

	it("filters credential patterns from object details", async () => {
		const fakeToken = `ghp_${"x".repeat(36)}`;
		const env = createTestEnv();
		const { deps, auditLogger } = createMockDeps();
		const app = makeApp(env, deps);

		const res = await postAudit(app, env, {
			requestId: "req-006",
			action: "tool_result",
			actor: "openclaw",
			details: { output: `Token: ${fakeToken}` },
		});

		expect(res.status).toBe(200);
		const entry = auditLogger.log.mock.calls[0][0];
		expect(entry.details).not.toContain(fakeToken);
		expect(entry.details).toContain("[REDACTED]");
	});

	// -----------------------------------------------------------------------
	// D1 write failure — 503
	// -----------------------------------------------------------------------

	it("returns 503 when D1 write fails", async () => {
		const auditLogger = createMockAuditLogger();
		auditLogger.log.mockRejectedValue(new Error("D1 connection timeout"));
		const { deps } = createMockDeps(auditLogger);
		const env = createTestEnv();
		const app = makeApp(env, deps);

		const res = await postAudit(app, env, {
			requestId: "req-007",
			action: "tool_call",
			actor: "openclaw",
			details: "some action",
		});

		expect(res.status).toBe(503);
		const body = (await res.json()) as { error: string };
		expect(body.error).toBe("Audit persistence failed");
	});
});
