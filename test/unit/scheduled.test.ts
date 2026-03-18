import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleScheduled } from "../../src/handlers/scheduled";
import type { Env } from "../../src/types";

// ---------------------------------------------------------------------------
// Module mocks — must be hoisted before any imports that pull these modules
// ---------------------------------------------------------------------------

vi.mock("../../src/container/openclaw-container", () => ({
	createOpenClawContainer: vi.fn(),
}));

vi.mock("../../src/agent/loop", () => ({
	runAgentLoop: vi.fn(),
}));

vi.mock("../../src/skills/loader", () => ({
	loadSkillContext: vi.fn(),
}));

vi.mock("../../src/tools/telegram", () => ({
	sendTelegramMessage: {
		requiresHitl: false,
		handler: vi.fn(),
	},
}));

// ---------------------------------------------------------------------------
// Import mocked modules so we can inspect / control them in tests
// ---------------------------------------------------------------------------

import { runAgentLoop } from "../../src/agent/loop";
import { createOpenClawContainer } from "../../src/container/openclaw-container";
import { loadSkillContext } from "../../src/skills/loader";
import { sendTelegramMessage } from "../../src/tools/telegram";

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

const mockAgentResult = {
	output: "Here is your daily briefing...",
	iterations: 3,
	status: "completed" as const,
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

function makeMockEnv(overrides: Partial<Env> = {}): Env {
	const db = makeMockDb();

	return {
		DB: db as unknown as D1Database,
		KV: {} as KVNamespace,
		R2: {} as R2Bucket,
		R2_SKILLS: {} as R2Bucket,
		R2_SESSIONS: {} as R2Bucket,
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
		WORKER_URL: "",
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

		// Default: container spawns successfully
		vi.mocked(createOpenClawContainer).mockResolvedValue(mockContainer);

		// Default: agent loop completes successfully
		vi.mocked(runAgentLoop).mockResolvedValue(mockAgentResult);

		// Default: Telegram send succeeds
		vi.mocked(sendTelegramMessage.handler).mockResolvedValue({ content: '{"ok":true}' });
	});

	// -------------------------------------------------------------------------
	// Audit logging
	// -------------------------------------------------------------------------

	it("writes a scheduled_briefing audit entry at the start of the run", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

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
	// Container spawn (Equip: offline, no credentials)
	// -------------------------------------------------------------------------

	it("spawns OpenClaw Container with only R2 bindings — no credentials", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(createOpenClawContainer).toHaveBeenCalledOnce();
		const [containerEnvArg, paramsArg] = vi.mocked(createOpenClawContainer).mock.calls[0] ?? [];

		// OpenClawContainerEnv has only CONTAINERS, R2_SKILLS, R2_SESSIONS
		expect(containerEnvArg).toHaveProperty("CONTAINERS");
		expect(containerEnvArg).toHaveProperty("R2_SKILLS");
		expect(containerEnvArg).toHaveProperty("R2_SESSIONS");
		expect(containerEnvArg).not.toHaveProperty("OPENAI_API_KEY");
		expect(containerEnvArg).not.toHaveProperty("SANDBOX_AUTH_TOKEN");
		expect(containerEnvArg).not.toHaveProperty("TELEGRAM_BOT_TOKEN");

		// Params: only sessionId, no googleReadOnlyToken
		expect(paramsArg).toHaveProperty("sessionId");
		expect(paramsArg).not.toHaveProperty("googleReadOnlyToken");
	});

	// -------------------------------------------------------------------------
	// Agent loop execution
	// -------------------------------------------------------------------------

	it("runs the Worker-driven agent loop with skill context and container", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(runAgentLoop).toHaveBeenCalledOnce();
		expect(runAgentLoop).toHaveBeenCalledWith(
			env,
			mockSkillContext,
			mockContainer,
			expect.stringContaining("briefing-"),
		);
	});

	it("sends agent loop output via Telegram", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(sendTelegramMessage.handler).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("Here is your daily briefing"),
			}),
			env,
		);
	});

	it("appends incomplete note when agent loop hits max iterations", async () => {
		vi.mocked(runAgentLoop).mockResolvedValueOnce({
			output: "Partial briefing...",
			iterations: 15,
			status: "max_iterations",
		});
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(sendTelegramMessage.handler).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("hit iteration limit"),
			}),
			env,
		);
	});

	it("sends error notification when agent loop returns error status", async () => {
		vi.mocked(runAgentLoop).mockResolvedValueOnce({
			output: "",
			iterations: 1,
			status: "error",
			error: "AI Gateway error: 429",
		});
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(sendTelegramMessage.handler).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("Briefing failed"),
			}),
			env,
		);
	});

	it("does not expose OPENAI_API_KEY or other secrets in container env", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(createOpenClawContainer).toHaveBeenCalledOnce();
		const containerEnvArg = vi.mocked(createOpenClawContainer).mock.calls[0]?.[0];
		expect(containerEnvArg).not.toHaveProperty("OPENAI_API_KEY");
		expect(containerEnvArg).not.toHaveProperty("ATLASSIAN_API_TOKEN");
		expect(containerEnvArg).not.toHaveProperty("BRAVE_SEARCH_KEY");
		expect(containerEnvArg).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
		expect(containerEnvArg).not.toHaveProperty("GOOGLE_CLIENT_SECRET");
	});

	it("cleans up container via ctx.waitUntil on success", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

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
});
