import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleScheduled } from "../../src/handlers/scheduled";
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

vi.mock("../../src/tools/telegram", () => ({
	sendTelegramMessage: {
		requiresHitl: false,
		handler: vi.fn(),
	},
}));

// ---------------------------------------------------------------------------
// Import mocked modules so we can inspect / control them in tests
// ---------------------------------------------------------------------------

import { createOpenClawContainer } from "../../src/container/openclaw-container";
import { refreshReadOnlyToken } from "../../src/services/google-oauth";
import { sendTelegramMessage } from "../../src/tools/telegram";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const mockContainerExec = vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
const mockContainerDestroy = vi.fn().mockResolvedValue(undefined);

const mockContainer = {
	id: "container-123",
	status: "running",
	exec: mockContainerExec,
	destroy: mockContainerDestroy,
};

function makeMockDb() {
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
				first: vi.fn().mockResolvedValue(null),
			}),
		}),
	};
}

/** Build a fake R2 object that returns a given text body. */
function makeR2Object(text: string) {
	return { text: () => Promise.resolve(text) };
}

function makeMockEnv(overrides: Partial<Env> = {}): Env {
	const db = makeMockDb();

	// Default R2_SKILLS: skill exists
	const defaultSkillsGet = vi.fn().mockResolvedValue(makeR2Object("# Comprehensive Update Skill"));
	// Default R2_SESSIONS: no result yet (poll times-out without explicit override)
	const defaultSessionsGet = vi.fn().mockResolvedValue(null);

	return {
		DB: db as unknown as D1Database,
		KV: {} as KVNamespace,
		R2: {} as R2Bucket,
		R2_SKILLS: { get: defaultSkillsGet } as unknown as R2Bucket,
		R2_SESSIONS: {
			get: defaultSessionsGet,
			put: vi.fn().mockResolvedValue(undefined),
		} as unknown as R2Bucket,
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

		// Default: OAuth returns a fresh token
		vi.mocked(refreshReadOnlyToken).mockResolvedValue({
			accessToken: "ya29.fresh-readonly-token",
			expiresIn: 3600,
		});

		// Default: container spawns successfully
		vi.mocked(createOpenClawContainer).mockResolvedValue(mockContainer);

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
		// Verify the action is captured in the bound values
		const bindCalls = db.prepare.mock.results.flatMap(
			(r: { value: { bind: ReturnType<typeof vi.fn> } }) => r.value.bind.mock.calls,
		);
		const boundActions = bindCalls.map((args: unknown[]) => args[1]);
		expect(boundActions).toContain("scheduled_briefing");
	});

	// -------------------------------------------------------------------------
	// Google OAuth
	// -------------------------------------------------------------------------

	it("refreshes the Google read-only token before spawning the container", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(refreshReadOnlyToken).toHaveBeenCalledOnce();
		expect(refreshReadOnlyToken).toHaveBeenCalledWith({
			clientId: env.GOOGLE_CLIENT_ID,
			clientSecret: env.GOOGLE_CLIENT_SECRET,
			refreshToken: env.GOOGLE_REFRESH_TOKEN_READONLY,
		});
	});

	// -------------------------------------------------------------------------
	// R2 skill loading
	// -------------------------------------------------------------------------

	it("loads comprehensive-update skill from R2_SKILLS", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		const r2Skills = env.R2_SKILLS as unknown as { get: ReturnType<typeof vi.fn> };
		expect(r2Skills.get).toHaveBeenCalledWith("skills/comprehensive-update/SKILL.md");
	});

	it("throws and sends Telegram error if skill is missing from R2_SKILLS", async () => {
		const env = makeMockEnv({
			R2_SKILLS: { get: vi.fn().mockResolvedValue(null) } as unknown as R2Bucket,
		});
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		// Should NOT spawn container
		expect(createOpenClawContainer).not.toHaveBeenCalled();
		// Should send failure notification to Telegram
		expect(sendTelegramMessage.handler).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("comprehensive-update skill not found"),
			}),
			env,
		);
	});

	// -------------------------------------------------------------------------
	// Container spawn
	// -------------------------------------------------------------------------

	it("spawns OpenClaw Container with correct env vars", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(createOpenClawContainer).toHaveBeenCalledOnce();
		expect(createOpenClawContainer).toHaveBeenCalledWith(
			expect.objectContaining({
				SANDBOX_AUTH_TOKEN: expect.any(String),
				ENVIRONMENT: "development",
				R2_SKILLS: env.R2_SKILLS,
				R2_SESSIONS: env.R2_SESSIONS,
			}),
			expect.objectContaining({
				googleReadOnlyToken: "ya29.fresh-readonly-token",
				sessionId: expect.stringContaining("briefing-"),
			}),
		);
	});

	it("writes skill prompt to R2 before invoking container", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		const r2Sessions = env.R2_SESSIONS as unknown as { put: ReturnType<typeof vi.fn> };
		expect(r2Sessions.put).toHaveBeenCalledWith(
			"current/prompt.md",
			expect.stringContaining("Comprehensive Update Skill"),
		);
	});

	it("exec'd command invokes openclaw with --print and --prompt-file flags", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(mockContainerExec).toHaveBeenCalledOnce();
		const execArgs = mockContainerExec.mock.calls[0]?.[0] as string[];
		expect(execArgs).toContain("openclaw");
		expect(execArgs).toContain("--print");
		expect(execArgs).toContain("--prompt-file");
		expect(execArgs).toContain("/root/.sessions/current/prompt.md");
	});

	it("does not expose OPENAI_API_KEY or other long-lived secrets in container env", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(createOpenClawContainer).toHaveBeenCalledOnce();
		const containerEnvArg = vi.mocked(createOpenClawContainer).mock.calls[0]?.[0];
		// OpenClawContainerEnv structurally excludes Worker-only secrets
		expect(containerEnvArg).not.toHaveProperty("OPENAI_API_KEY");
		expect(containerEnvArg).not.toHaveProperty("ATLASSIAN_API_TOKEN");
		expect(containerEnvArg).not.toHaveProperty("BRAVE_SEARCH_KEY");
		expect(containerEnvArg).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
		expect(containerEnvArg).not.toHaveProperty("GOOGLE_CLIENT_SECRET");
	});

	// -------------------------------------------------------------------------
	// Polling / Telegram result delivery
	// -------------------------------------------------------------------------

	it("registers poll for R2 result via ctx.waitUntil", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();

		await handleScheduled(env, ctx);

		expect(ctx.waitUntil).toHaveBeenCalledOnce();
		// waitUntil receives a Promise
		const arg = (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
		expect(arg).toBeInstanceOf(Promise);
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

	it("handles Google OAuth failure gracefully — does not throw", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		vi.mocked(refreshReadOnlyToken).mockRejectedValueOnce(
			new Error("Google OAuth refresh failed: invalid_grant"),
		);

		await expect(handleScheduled(env, ctx)).resolves.not.toThrow();
		expect(createOpenClawContainer).not.toHaveBeenCalled();
	});

	it("strips credential patterns from error messages before Telegram send (Invariant #1)", async () => {
		const env = makeMockEnv();
		const ctx = makeMockCtx();
		// Error message containing a fake OpenAI key matching the credential pattern
		// Pattern: sk-[a-zA-Z0-9]{32,} — use 32 alphanumeric chars after sk-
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
