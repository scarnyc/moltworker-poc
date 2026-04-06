import { describe, expect, it } from "vitest";
import {
	createOpenClawContainer,
	type OpenClawContainerEnv,
} from "../../src/container/openclaw-container";

// ---------------------------------------------------------------------------
// Secrets that must NEVER appear in container env vars
// ---------------------------------------------------------------------------

const FORBIDDEN_SECRETS = [
	"OPENAI_API_KEY_REAL", // The real OpenAI key — container gets SANDBOX_AUTH_TOKEN as OPENAI_API_KEY
	"ANTHROPIC_API_KEY",
	"GOOGLE_AI_KEY",
	"ATLASSIAN_API_TOKEN",
	"ATLASSIAN_EMAIL",
	"GOOGLE_CLIENT_ID",
	"GOOGLE_CLIENT_SECRET",
	"GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
	"GOOGLE_REFRESH_TOKEN_READONLY",
	"GRANOLA_API_KEY",
	"GRANOLA_OAUTH_TOKEN",
	"GRANOLA_REFRESH_TOKEN",
	"GRANOLA_CLIENT_ID",
	"TELEGRAM_BOT_TOKEN",
	"TELEGRAM_ACCESS_TOKEN",
	"BRAVE_SEARCH_KEY",
	"CODE_DEPLOY_KEY",
	"ADMIN_API_KEY",
	"CF_AIG_TOKEN",
	"BOARD_AUTH_TOKEN",
];

// ---------------------------------------------------------------------------
// Allowed env vars for the container
// ---------------------------------------------------------------------------

const EXPECTED_BASE_ENV_VARS = [
	"SESSION_ID",
	"OPENCLAW_HOME",
	"OPENAI_BASE_URL",
	"MCP_SERVER_URL",
	"WORKER_URL",
	"SANDBOX_AUTH_TOKEN",
	"OPENAI_API_KEY", // This is the SANDBOX_AUTH_TOKEN, not the real OpenAI key
	"GOOGLE_WORKSPACE_CLI_TOKEN",
	"GIT_ACCESS_TIER",
];

// ---------------------------------------------------------------------------
// Stub for the Durable Object binding — captures envVars passed to start()
// ---------------------------------------------------------------------------

function createMockContainersBinding(): {
	binding: DurableObjectNamespace;
	capturedEnvVars: () => Record<string, string>;
} {
	let captured: Record<string, string> = {};

	const mockStub = {
		start: async (opts: { envVars: Record<string, string>; enableInternet: boolean }) => {
			captured = { ...opts.envVars };
		},
		destroy: async () => {},
	};

	const binding = {
		newUniqueId: () => ({
			toString: () => "mock-do-id-12345",
		}),
		get: () => mockStub,
	} as unknown as DurableObjectNamespace;

	return {
		binding,
		capturedEnvVars: () => captured,
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Container Security — Credential Isolation", () => {
	const SANDBOX_TOKEN = "test-sandbox-token-xyz";
	const WORKER_URL = "https://moltworker.moltworkers.workers.dev";

	function makeMinimalEnv(
		overrides?: Partial<OpenClawContainerEnv>,
	): OpenClawContainerEnv & { CONTAINERS: DurableObjectNamespace } {
		const mock = createMockContainersBinding();
		return {
			CONTAINERS: mock.binding,
			R2_SKILLS: {} as R2Bucket,
			R2_SESSIONS: {} as R2Bucket,
			SANDBOX_AUTH_TOKEN: SANDBOX_TOKEN,
			WORKER_URL,
			CF_ACCOUNT_ID: "test-account-id",
			...overrides,
		};
	}

	describe("No real API keys reach the container", () => {
		it("container envVars do not contain any Worker-only secrets", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({ CONTAINERS: mock.binding });

			await createOpenClawContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.short-lived-access-token",
			});

			const envVars = mock.capturedEnvVars();

			for (const secret of FORBIDDEN_SECRETS) {
				expect(envVars).not.toHaveProperty(
					secret,
					`Container env must NOT contain Worker-only secret: ${secret}`,
				);
			}
		});

		it("OPENAI_API_KEY equals SANDBOX_AUTH_TOKEN (not a real OpenAI key)", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({ CONTAINERS: mock.binding });

			await createOpenClawContainer(env, {
				sessionId: "sess-002",
				googleReadOnlyToken: "ya29.test-token",
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars.OPENAI_API_KEY).toBe(SANDBOX_TOKEN);
			// Verify it's NOT a real OpenAI key pattern
			expect(envVars.OPENAI_API_KEY).not.toMatch(/^sk-/);
		});

		it("SANDBOX_AUTH_TOKEN is present for Worker auth", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({ CONTAINERS: mock.binding });

			await createOpenClawContainer(env, {
				sessionId: "sess-003",
				googleReadOnlyToken: "ya29.test-token",
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars.SANDBOX_AUTH_TOKEN).toBe(SANDBOX_TOKEN);
		});
	});

	describe("Only scoped credentials provided", () => {
		it("contains all expected base env vars", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({ CONTAINERS: mock.binding });

			await createOpenClawContainer(env, {
				sessionId: "sess-004",
				googleReadOnlyToken: "ya29.test-token",
			});

			const envVars = mock.capturedEnvVars();
			for (const key of EXPECTED_BASE_ENV_VARS) {
				expect(key in envVars, `Missing expected env var: ${key}`).toBe(true);
			}
		});

		it("Google token is a short-lived access token, not a refresh token", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({ CONTAINERS: mock.binding });
			const accessToken = "ya29.a0ARrdaM8xxxxxxxx";

			await createOpenClawContainer(env, {
				sessionId: "sess-005",
				googleReadOnlyToken: accessToken,
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars.GOOGLE_WORKSPACE_CLI_TOKEN).toBe(accessToken);
			// Must NOT contain refresh token
			expect(envVars).not.toHaveProperty("GOOGLE_REFRESH_TOKEN_READONLY");
			expect(envVars).not.toHaveProperty("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
		});

		it("R2 FUSE credentials only passed when all 3 are configured", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({
				CONTAINERS: mock.binding,
				R2_ACCESS_KEY_ID: "r2-key-id",
				R2_SECRET_ACCESS_KEY: "r2-secret",
				CF_ACCOUNT_ID: "cf-acct-123",
			});

			await createOpenClawContainer(env, {
				sessionId: "sess-006",
				googleReadOnlyToken: "ya29.test",
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars.AWS_ACCESS_KEY_ID).toBe("r2-key-id");
			expect(envVars.AWS_SECRET_ACCESS_KEY).toBe("r2-secret");
			expect(envVars.CF_ACCOUNT_ID).toBe("cf-acct-123");
		});

		it("R2 FUSE credentials omitted when R2_ACCESS_KEY_ID is missing", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({
				CONTAINERS: mock.binding,
				R2_ACCESS_KEY_ID: undefined,
				R2_SECRET_ACCESS_KEY: undefined,
			});

			await createOpenClawContainer(env, {
				sessionId: "sess-007",
				googleReadOnlyToken: "ya29.test",
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars).not.toHaveProperty("AWS_ACCESS_KEY_ID");
			expect(envVars).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
		});

		it("OTel vars only passed when endpoint is configured", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({
				CONTAINERS: mock.binding,
				OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com",
				OTEL_EXPORTER_OTLP_HEADERS_AUTH: "test-otel-token",
			});

			await createOpenClawContainer(env, {
				sessionId: "sess-008",
				googleReadOnlyToken: "ya29.test",
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("https://otel.example.com");
			expect(envVars.OTEL_EXPORTER_OTLP_HEADERS_AUTH).toBe("test-otel-token");
		});

		it("OTel vars omitted when endpoint is not configured", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({
				CONTAINERS: mock.binding,
				OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
				OTEL_EXPORTER_OTLP_HEADERS_AUTH: undefined,
			});

			await createOpenClawContainer(env, {
				sessionId: "sess-009",
				googleReadOnlyToken: "ya29.test",
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars).not.toHaveProperty("OTEL_EXPORTER_OTLP_ENDPOINT");
			expect(envVars).not.toHaveProperty("OTEL_EXPORTER_OTLP_HEADERS_AUTH");
		});
	});

	describe("URL construction safety", () => {
		it("WORKER_URL must be HTTPS", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({
				CONTAINERS: mock.binding,
				WORKER_URL: "http://insecure.example.com",
			});

			await expect(
				createOpenClawContainer(env, {
					sessionId: "sess-010",
					googleReadOnlyToken: "ya29.test",
				}),
			).rejects.toThrow("WORKER_URL must be a valid HTTPS URL");
		});

		it("OPENAI_BASE_URL points to Worker LLM proxy", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({ CONTAINERS: mock.binding });

			await createOpenClawContainer(env, {
				sessionId: "sess-011",
				googleReadOnlyToken: "ya29.test",
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars.OPENAI_BASE_URL).toBe(`${WORKER_URL}/api/sandbox/llm`);
			expect(envVars.MCP_SERVER_URL).toBe(`${WORKER_URL}/api/mcp`);
		});

		it("trailing slash on WORKER_URL is stripped", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({
				CONTAINERS: mock.binding,
				WORKER_URL: "https://moltworker.example.com/",
			});

			await createOpenClawContainer(env, {
				sessionId: "sess-012",
				googleReadOnlyToken: "ya29.test",
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars.OPENAI_BASE_URL).toBe("https://moltworker.example.com/api/sandbox/llm");
			expect(envVars.WORKER_URL).toBe("https://moltworker.example.com");
		});
	});

	describe("Missing bindings", () => {
		it("throws when CONTAINERS binding is missing", async () => {
			const env = makeMinimalEnv();
			// biome-ignore lint/performance/noDelete: test needs to remove property
			delete (env as Record<string, unknown>).CONTAINERS;

			await expect(
				createOpenClawContainer(env as unknown as OpenClawContainerEnv, {
					sessionId: "sess-013",
					googleReadOnlyToken: "ya29.test",
				}),
			).rejects.toThrow("CONTAINERS binding not configured");
		});
	});

	describe("GIT_ACCESS_TIER defaulting", () => {
		it("defaults to write when not specified", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({ CONTAINERS: mock.binding });

			await createOpenClawContainer(env, {
				sessionId: "sess-014",
				googleReadOnlyToken: "ya29.test",
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars.GIT_ACCESS_TIER).toBe("write");
		});

		it("respects explicit gitAccessTier parameter", async () => {
			const mock = createMockContainersBinding();
			const env = makeMinimalEnv({ CONTAINERS: mock.binding });

			await createOpenClawContainer(env, {
				sessionId: "sess-015",
				googleReadOnlyToken: "ya29.test",
				gitAccessTier: "read",
			});

			const envVars = mock.capturedEnvVars();
			expect(envVars.GIT_ACCESS_TIER).toBe("read");
		});
	});
});
