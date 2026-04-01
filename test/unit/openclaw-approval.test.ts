import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
	OPENCLAW_CLI_ALLOWED_COMMANDS,
	type OpenclawApprovalDeps,
	handleOpenclawApprovalCheck,
	handleOpenclawApprovalConsume,
	handleOpenclawApprovalRequest,
} from "../../src/handlers/openclaw-approval";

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

function createMockDeps(overrides?: Partial<OpenclawApprovalDeps>): OpenclawApprovalDeps {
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
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------

function makeApp(deps?: OpenclawApprovalDeps) {
	const app = new Hono<{ Bindings: TestEnv }>();
	app.post("/request-approval", (c) =>
		handleOpenclawApprovalRequest(c as never, deps),
	);
	app.get("/check-approval", (c) =>
		handleOpenclawApprovalCheck(c as never, deps),
	);
	app.post("/consume-approval", handleOpenclawApprovalConsume as never);
	return app;
}

async function postRequest(
	app: ReturnType<typeof makeApp>,
	env: TestEnv,
	body: unknown,
) {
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

async function getCheck(
	app: ReturnType<typeof makeApp>,
	env: TestEnv,
	id: string,
) {
	return app.request(`/check-approval?id=${id}`, { method: "GET" }, env);
}

// ---------------------------------------------------------------------------
// Tests: Allowed commands constant
// ---------------------------------------------------------------------------

describe("OPENCLAW_CLI_ALLOWED_COMMANDS", () => {
	it("contains exactly 16 diagnostic commands", () => {
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.size).toBe(16);
	});

	it("is frozen (Invariant #6)", () => {
		expect(Object.isFrozen(OPENCLAW_CLI_ALLOWED_COMMANDS)).toBe(true);
	});

	it("includes all gateway-dependent commands", () => {
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw security audit --deep")).toBe(true);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw security audit --deep --json")).toBe(true);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw status")).toBe(true);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw gateway status")).toBe(true);
	});

	it("includes all standalone commands", () => {
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw doctor")).toBe(true);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw doctor --fix")).toBe(true);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw config validate")).toBe(true);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw security audit")).toBe(true);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw skills list")).toBe(true);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw models list")).toBe(true);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw plugins list")).toBe(true);
	});

	it("rejects unknown commands", () => {
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw deploy")).toBe(false);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("rm -rf /")).toBe(false);
		expect(OPENCLAW_CLI_ALLOWED_COMMANDS.has("openclaw gateway restart")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Tests: POST /request-approval
// ---------------------------------------------------------------------------

describe("handleOpenclawApprovalRequest", () => {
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

	it("rejects missing command field", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, { sessionId: "test-session" });
		expect(res.status).toBe(400);
	});

	it("rejects missing sessionId field", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, { command: "openclaw status" });
		expect(res.status).toBe(400);
	});

	it("rejects sessionId with invalid characters", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			command: "openclaw status",
			sessionId: "test/../../../etc/passwd",
		});
		expect(res.status).toBe(400);
	});

	it("returns 403 for commands not in allowlist", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			command: "openclaw security audit --deep --fix",
			sessionId: "test-session",
		});
		expect(res.status).toBe(403);
		const data = await res.json();
		expect(data.error).toContain("not in approved");
		// Should NOT include allowed list in response (security review fix)
		expect(data.allowed).toBeUndefined();
	});

	it("returns 403 for arbitrary shell commands", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			command: "rm -rf /",
			sessionId: "test-session",
		});
		expect(res.status).toBe(403);
	});

	it("returns 403 for partial allowlist matches", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			command: "openclaw status && rm -rf /",
			sessionId: "test-session",
		});
		expect(res.status).toBe(403);
	});

	it("returns 403 for prefix matches with extra args", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			command: "openclaw security audit --deep --json --output=/tmp/exfil",
			sessionId: "test-session",
		});
		expect(res.status).toBe(403);
	});

	it("calls audit logger and requestConfirmation on valid command (DI)", async () => {
		const deps = createMockDeps();
		const app = makeApp(deps);
		const env = createTestEnv();
		const res = await postRequest(app, env, {
			command: "openclaw status",
			sessionId: "test-session",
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
				toolName: "container_openclaw_cli",
				args: { command: "openclaw status" },
			}),
		);
	});
});

// ---------------------------------------------------------------------------
// Tests: GET /check-approval
// ---------------------------------------------------------------------------

describe("handleOpenclawApprovalCheck", () => {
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

	it("returns 403 when tool_name does not match container_openclaw_cli", async () => {
		const app = makeApp();
		const env = createTestEnv({
			firstResult: { tool_name: "send_email" },
		});
		const res = await getCheck(app, env, "conf-0123456789abcdef");
		expect(res.status).toBe(403);
		const data = await res.json();
		expect(data.error).toContain("does not belong");
	});

	it("returns status for valid container_openclaw_cli confirmation (DI)", async () => {
		const deps = createMockDeps({
			pollConfirmationFn: vi.fn().mockResolvedValue({ status: "approved" }),
		});
		const app = makeApp(deps);
		const env = createTestEnv({
			firstResult: { tool_name: "container_openclaw_cli" },
		});
		const res = await getCheck(app, env, "conf-0123456789abcdef");
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.status).toBe("approved");
	});
});

// ---------------------------------------------------------------------------
// Tests: POST /consume-approval
// ---------------------------------------------------------------------------

describe("handleOpenclawApprovalConsume", () => {
	it("returns 400 for missing id parameter", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await app.request("/consume-approval", { method: "POST" }, env);
		expect(res.status).toBe(400);
	});

	it("returns 400 for invalid confirmation ID format", async () => {
		const app = makeApp();
		const env = createTestEnv();
		const res = await app.request(
			"/consume-approval?id=invalid",
			{ method: "POST" },
			env,
		);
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
});
