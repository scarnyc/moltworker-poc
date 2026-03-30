import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleScheduled, handleScheduledTasks } from "../../src/handlers/scheduled";
import type { Env } from "../../src/types";

// ---------------------------------------------------------------------------
// Module mocks — must be hoisted before any imports that pull these modules
// ---------------------------------------------------------------------------

vi.mock("../../src/container/openclaw-container", () => ({
	createOpenClawContainer: vi.fn(),
}));

vi.mock("../../src/services/google-oauth", () => ({
	refreshReadOnlyToken: vi.fn(),
}));

vi.mock("../../src/skills/loader", () => ({
	loadSkillContext: vi.fn(),
}));

vi.mock("../../src/tools/telegram", () => ({
	sendTelegramMessage: {
		requiresHitl: false,
		handler: vi.fn(),
	},
	splitAndSend: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Import mocked modules so we can inspect / control them in tests
// ---------------------------------------------------------------------------

import { createOpenClawContainer } from "../../src/container/openclaw-container";
import { refreshReadOnlyToken } from "../../src/services/google-oauth";
import { loadSkillContext } from "../../src/skills/loader";
import { sendTelegramMessage, splitAndSend } from "../../src/tools/telegram";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const mockContainerDestroy = vi.fn().mockResolvedValue(undefined);

const mockContainer = {
	id: "container-123",
	status: "running",
	exec: vi.fn(),
	destroy: mockContainerDestroy,
};

const mockSkillContext = {
	metadata: {
		name: "comprehensive-update",
		description: "Daily briefing",
		containerPath: "/root/skills/comprehensive-update",
		r2PromptKey: "skills/comprehensive-update/SKILL.md",
		tools: ["google_gmail_list", "google_calendar_events"],
	},
	prompt: "# Comprehensive Update Skill\nYou are a productivity agent...",
	availableTools: [],
};

const mockGoogleToken = {
	accessToken: "ya29.mock-google-token",
	expiresIn: 3600,
};

function makeMockDb() {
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

function makeMockR2Sessions() {
	const store = new Map<string, string>();
	return {
		put: vi.fn(async (key: string, value: string) => {
			store.set(key, value);
		}),
		get: vi.fn(async (key: string) => {
			const value = store.get(key);
			if (!value) return null;
			return { text: async () => value };
		}),
		_store: store,
	};
}

function makeMockEnv(overrides: Partial<Env> = {}): Env {
	const db = makeMockDb();
	const r2Sessions = makeMockR2Sessions();

	return {
		DB: db as unknown as D1Database,
		KV: {} as KVNamespace,
		R2: {} as R2Bucket,
		R2_SKILLS: {} as R2Bucket,
		R2_SESSIONS: r2Sessions as unknown as R2Bucket,
		R2_WORKSPACE: {} as R2Bucket,
		CONTAINERS: {},
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		OPENAI_API_KEY: "sk-test-key",
		ATLASSIAN_API_TOKEN: "test-atlassian-token",
		ATLASSIAN_EMAIL: "test@example.com",
		ATLASSIAN_DOMAIN: "example.atlassian.net",
		GOOGLE_CLIENT_ID: "test-client-id",
		GOOGLE_CLIENT_SECRET: "test-client-secret",
		GOOGLE_FULL_SCOPE_REFRESH_TOKEN: "test-full-refresh",
		GOOGLE_REFRESH_TOKEN_READONLY: "test-readonly-refresh",
		GRANOLA_API_KEY: "test-granola-key",
		TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
		TELEGRAM_CHAT_ID: "12345",
		BRAVE_SEARCH_KEY: "test-brave-key",
		CODE_DEPLOY_KEY: "test-deploy-key",
		ENVIRONMENT: "development",
		AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/account/gateway",
		WORKER_URL: "https://moltworker.example.com",
		...overrides,
	} as Env;
}

function makeMockCtx(): ExecutionContext {
	return {
		waitUntil: vi.fn(),
		passThroughOnException: vi.fn(),
	} as unknown as ExecutionContext;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleScheduled", () => {
	beforeEach(() => {
		vi.clearAllMocks();

		// Default: skill loads successfully
		vi.mocked(loadSkillContext).mockResolvedValue(mockSkillContext);

		// Default: Google token refresh succeeds
		vi.mocked(refreshReadOnlyToken).mockResolvedValue(mockGoogleToken);

		// Default: container spawns successfully
		vi.mocked(createOpenClawContainer).mockResolvedValue(mockContainer);

		// Default: Telegram send succeeds
		vi.mocked(sendTelegramMessage.handler).mockResolvedValue({ content: '{"ok":true}' });

		// Default: splitAndSend succeeds
		vi.mocked(splitAndSend).mockResolvedValue({ chunks: 1, results: [{ content: '{"ok":true}' }] });
	});

	// -------------------------------------------------------------------------
	// Audit logging
	// -------------------------------------------------------------------------

	it("writes a scheduled_briefing audit entry at the start of the run", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		// Simulate OpenClaw writing a response
		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;
			await r2.put(`sessions/${params.sessionId}/current/response.md`, "Briefing content");
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		const db = env.DB as unknown as ReturnType<typeof makeMockDb>;
		expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO audit_log"));
		const bindCalls = db.prepare.mock.results.flatMap(
			(r: { value: { bind: ReturnType<typeof vi.fn> } }) => r.value.bind.mock.calls,
		);
		const boundActions = bindCalls.map((args: unknown[]) => args[1]);
		expect(boundActions).toContain("scheduled_briefing");
	});

	// -------------------------------------------------------------------------
	// Skill loading (three-tier loader)
	// -------------------------------------------------------------------------

	it("loads comprehensive-update skill via loadSkillContext", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		// Simulate response so handler completes
		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;
			await r2.put(`sessions/${params.sessionId}/current/response.md`, "Done");
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		expect(loadSkillContext).toHaveBeenCalledOnce();
		expect(loadSkillContext).toHaveBeenCalledWith("comprehensive-update", env.KV, env.R2_SKILLS);
	});

	it("sends Telegram error if skill loading fails", async () => {
		vi.mocked(loadSkillContext).mockRejectedValueOnce(
			new Error("Skill prompt not found in R2: skills/comprehensive-update/SKILL.md"),
		);
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(createOpenClawContainer).not.toHaveBeenCalled();
		expect(sendTelegramMessage.handler).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("Scheduled briefing failed"),
			}),
			env,
		);
	});

	// -------------------------------------------------------------------------
	// Google token refresh
	// -------------------------------------------------------------------------

	it("refreshes a read-only Google token before spawning container", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;
			await r2.put(`sessions/${params.sessionId}/current/response.md`, "Done");
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		expect(refreshReadOnlyToken).toHaveBeenCalledOnce();
		expect(refreshReadOnlyToken).toHaveBeenCalledWith({
			clientId: "test-client-id",
			clientSecret: "test-client-secret",
			refreshToken: "test-readonly-refresh",
		});
	});

	// -------------------------------------------------------------------------
	// Prompt writing to R2
	// -------------------------------------------------------------------------

	it("writes skill prompt to R2 before spawning container", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;

		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			await r2.put(`sessions/${params.sessionId}/current/response.md`, "Done");
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		// Verify prompt was written to R2 with session-type marker prepended
		expect(r2.put).toHaveBeenCalledWith(
			expect.stringMatching(/^sessions\/briefing-.*\/current\/prompt\.md$/),
			expect.stringContaining(mockSkillContext.prompt),
		);

		// Verify prompt was written BEFORE container was spawned
		const putCallOrder = r2.put.mock.invocationCallOrder[0] ?? 0;
		const createCallOrder = vi.mocked(createOpenClawContainer).mock.invocationCallOrder[0] ?? 0;
		expect(putCallOrder).toBeLessThan(createCallOrder);
	});

	// -------------------------------------------------------------------------
	// Session-type marker
	// -------------------------------------------------------------------------

	it("writes prompt to R2 with briefing session-type marker", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;

		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			await r2.put(`sessions/${params.sessionId}/current/response.md`, "Done");
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		const promptPut = r2.put.mock.calls.find((c: string[]) => c[0].endsWith("prompt.md"));
		expect(promptPut).toBeDefined();
		const written = promptPut?.[1] as string;
		expect(written).toMatch(/^## Session type\nbriefing/);
		expect(written).toContain(mockSkillContext.prompt);
	});

	// -------------------------------------------------------------------------
	// Container spawn (restored: with Worker connectivity)
	// -------------------------------------------------------------------------

	it("spawns container with SANDBOX_AUTH_TOKEN and WORKER_URL", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;
			await r2.put(`sessions/${params.sessionId}/current/response.md`, "Done");
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		expect(createOpenClawContainer).toHaveBeenCalledOnce();
		const [containerEnvArg, paramsArg] = vi.mocked(createOpenClawContainer).mock.calls[0] ?? [];

		// OpenClawContainerEnv now includes SANDBOX_AUTH_TOKEN and WORKER_URL
		expect(containerEnvArg).toHaveProperty("CONTAINERS");
		expect(containerEnvArg).toHaveProperty("R2_SKILLS");
		expect(containerEnvArg).toHaveProperty("R2_SESSIONS");
		expect(containerEnvArg).toHaveProperty("SANDBOX_AUTH_TOKEN", "test-sandbox-token");
		expect(containerEnvArg).toHaveProperty("WORKER_URL", "https://moltworker.example.com");

		// Params include googleReadOnlyToken
		expect(paramsArg).toHaveProperty("sessionId");
		expect(paramsArg).toHaveProperty("googleReadOnlyToken", "ya29.mock-google-token");
	});

	it("does not expose OPENAI_API_KEY or other Worker-only secrets in container env", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;
			await r2.put(`sessions/${params.sessionId}/current/response.md`, "Done");
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		expect(createOpenClawContainer).toHaveBeenCalledOnce();
		const containerEnvArg = vi.mocked(createOpenClawContainer).mock.calls[0]?.[0];
		expect(containerEnvArg).not.toHaveProperty("OPENAI_API_KEY");
		expect(containerEnvArg).not.toHaveProperty("ATLASSIAN_API_TOKEN");
		expect(containerEnvArg).not.toHaveProperty("BRAVE_SEARCH_KEY");
		expect(containerEnvArg).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
		expect(containerEnvArg).not.toHaveProperty("GOOGLE_CLIENT_SECRET");
	});

	// -------------------------------------------------------------------------
	// R2 polling for response
	// -------------------------------------------------------------------------

	it("sends response content via Telegram when OpenClaw writes response", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;
			await r2.put(
				`sessions/${params.sessionId}/current/response.md`,
				"Here is your daily briefing...",
			);
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		expect(splitAndSend).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("Here is your daily briefing"),
			}),
			env,
		);
	});

	it("sends timeout message when OpenClaw does not produce response", async () => {
		vi.useFakeTimers();
		try {
			const env = makeMockEnv();
			const ctx = makeMockCtx();

			// Container spawns but never writes a response — R2 get always returns null
			const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;
			r2.get.mockResolvedValue(null);

			// Start the handler (will block on polling)
			const handlerPromise = handleScheduled(env, ctx);

			// Advance past the 5-minute poll timeout
			await vi.advanceTimersByTimeAsync(310_000);

			await handlerPromise;

			expect(sendTelegramMessage.handler).toHaveBeenCalledWith(
				expect.objectContaining({
					text: expect.stringContaining("timed out"),
				}),
				env,
			);
			expect(mockContainerDestroy).toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("cleans up container via ctx.waitUntil on success", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;
			await r2.put(`sessions/${params.sessionId}/current/response.md`, "Done");
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		expect(ctx.waitUntil).toHaveBeenCalledOnce();
	});

	// -------------------------------------------------------------------------
	// Error handling
	// -------------------------------------------------------------------------

	it("handles container spawn failure gracefully — does not throw", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		vi.mocked(createOpenClawContainer).mockRejectedValueOnce(new Error("spawn failed"));

		await expect(handleScheduled(env, ctx)).resolves.not.toThrow();
	});

	it("sends Telegram failure notification when container spawn fails", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		vi.mocked(createOpenClawContainer).mockRejectedValueOnce(new Error("quota exceeded"));

		await handleScheduled(env, ctx);

		expect(sendTelegramMessage.handler).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("Scheduled briefing failed"),
			}),
			env,
		);
	});

	it("audit-logs error action on failure", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		vi.mocked(createOpenClawContainer).mockRejectedValueOnce(new Error("container unavailable"));

		await handleScheduled(env, ctx);

		const db = env.DB as unknown as ReturnType<typeof makeMockDb>;
		const bindCalls = db.prepare.mock.results.flatMap(
			(r: { value: { bind: ReturnType<typeof vi.fn> } }) => r.value.bind.mock.calls,
		);
		const boundActions = bindCalls.map((args: unknown[]) => args[1]);
		expect(boundActions).toContain("scheduled_briefing_error");
	});

	it("handles skill loading failure gracefully — does not throw", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		vi.mocked(loadSkillContext).mockRejectedValueOnce(new Error("Skill not found"));

		await expect(handleScheduled(env, ctx)).resolves.not.toThrow();
		expect(createOpenClawContainer).not.toHaveBeenCalled();
	});

	it("strips credential patterns from error messages before Telegram send (Invariant #1)", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		// Error message containing a fake OpenAI key matching the credential pattern
		const fakeKey = `sk-${"a".repeat(32)}`;
		vi.mocked(createOpenClawContainer).mockRejectedValueOnce(
			new Error(`failed with token ${fakeKey}`),
		);

		await handleScheduled(env, ctx);

		const telegramCall = vi.mocked(sendTelegramMessage.handler).mock.calls[0];
		const sentText = (telegramCall?.[0] as { text: string }).text;
		expect(sentText).not.toContain(fakeKey);
	});

	it("passes OpenClaw response to splitAndSend for credential-filtered multi-message delivery (Invariant #1 — success path)", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		const fakeKey = `sk-${"a".repeat(32)}`;

		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;
			await r2.put(
				`sessions/${params.sessionId}/current/response.md`,
				`Your briefing includes token ${fakeKey} in the output`,
			);
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		// splitAndSend receives pre-filtered text — full-response credential filter applied
		// before chunking to catch patterns that might span chunk boundaries (Invariant #1).
		// Per-chunk filtering in splitAndSend is defense-in-depth.
		expect(splitAndSend).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.not.stringContaining(fakeKey),
			}),
			env,
		);
	});

	it("handles Google token refresh failure gracefully", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		vi.mocked(refreshReadOnlyToken).mockRejectedValueOnce(
			new Error("Google OAuth refresh failed: invalid_grant"),
		);

		await expect(handleScheduled(env, ctx)).resolves.not.toThrow();
		expect(createOpenClawContainer).not.toHaveBeenCalled();
		expect(sendTelegramMessage.handler).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("Scheduled briefing failed"),
			}),
			env,
		);
	});

	it("audit-logs completion with timedOut and outputLength fields", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		vi.mocked(createOpenClawContainer).mockImplementation(async (_env, params) => {
			const r2 = env.R2_SESSIONS as unknown as ReturnType<typeof makeMockR2Sessions>;
			await r2.put(`sessions/${params.sessionId}/current/response.md`, "Briefing content");
			return mockContainer;
		});

		await handleScheduled(env, ctx);

		const db = env.DB as unknown as ReturnType<typeof makeMockDb>;
		const bindCalls = db.prepare.mock.results.flatMap(
			(r: { value: { bind: ReturnType<typeof vi.fn> } }) => r.value.bind.mock.calls,
		);
		const boundActions = bindCalls.map((args: unknown[]) => args[1]);
		expect(boundActions).toContain("scheduled_briefing_complete");

		// Find the completion log entry details
		const completionCall = bindCalls.find(
			(args: unknown[]) => args[1] === "scheduled_briefing_complete",
		);
		const details = JSON.parse(completionCall?.[3] as string);
		expect(details).toHaveProperty("timedOut", false);
		expect(details).toHaveProperty("outputLength");
	});
});

// ---------------------------------------------------------------------------
// handleScheduledTasks — session-type marker
// ---------------------------------------------------------------------------

describe("handleScheduledTasks — session-type marker", () => {
	beforeEach(() => {
		vi.clearAllMocks();

		vi.mocked(loadSkillContext).mockResolvedValue({
			metadata: {
				name: "test-skill",
				description: "Test",
				containerPath: "/root/skills/test",
				r2PromptKey: "skills/test/SKILL.md",
				tools: [],
			},
			prompt: "Do the task",
			availableTools: [],
		});

		vi.mocked(refreshReadOnlyToken).mockResolvedValue({
			accessToken: "ya29.mock-token",
			expiresIn: 3600,
		});

		vi.mocked(createOpenClawContainer).mockResolvedValue(mockContainer);
	});

	it("writes prompt to R2 with scheduled-task session-type marker", async () => {
		const r2Sessions = makeMockR2Sessions();
		const r2Workspace = {
			get: vi.fn().mockResolvedValue(null),
			put: vi.fn().mockResolvedValue(undefined),
		};

		// DB mock that returns one due task from queryDueTasks
		const dueTask = {
			id: "sched-marker-1",
			summary: "Test scheduled task",
			trigger_at: new Date(Date.now() - 60_000).toISOString(),
			recurrence: null,
			skill: null,
			tools: null,
			status: "approved",
			created_by_session: "sess-1",
			created_at: new Date().toISOString(),
		};

		const db = {
			prepare: vi.fn().mockImplementation((sql: string) => {
				if (sql.includes("SELECT * FROM scheduled_tasks")) {
					return {
						bind: vi.fn().mockReturnValue({
							all: vi.fn().mockResolvedValue({ results: [dueTask] }),
							run: vi.fn().mockResolvedValue({ success: true }),
							first: vi.fn().mockResolvedValue(null),
						}),
						first: vi.fn().mockResolvedValue(null),
					};
				}
				return {
					bind: vi.fn().mockReturnValue({
						run: vi.fn().mockResolvedValue({ success: true }),
						first: vi.fn().mockResolvedValue(null),
					}),
					first: vi.fn().mockResolvedValue(null),
				};
			}),
			batch: vi.fn().mockResolvedValue([{ success: true }]),
		};

		const env = makeMockEnv({
			DB: db as unknown as D1Database,
			R2_SESSIONS: r2Sessions as unknown as R2Bucket,
			R2_WORKSPACE: r2Workspace as unknown as R2Bucket,
		});
		const ctx = makeMockCtx();

		await handleScheduledTasks(env, ctx);

		const promptPut = r2Sessions.put.mock.calls.find((c: string[]) => c[0].endsWith("prompt.md"));
		expect(promptPut).toBeDefined();
		const written = promptPut?.[1] as string;
		expect(written).toMatch(/^## Session type\nscheduled-task/);
		expect(written).toContain("Test scheduled task");
	});
});
