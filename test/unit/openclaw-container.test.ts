import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type OpenClawContainerEnv,
	createOpenClawContainer,
} from "../../src/container/openclaw-container";

// Mock the DO stub returned by CONTAINERS.get()
const mockStub = {
	start: vi.fn().mockResolvedValue(undefined),
	destroy: vi.fn().mockResolvedValue(undefined),
};

const mockId = {
	toString: () => "container-123",
};

const mockContainersBinding = {
	newUniqueId: vi.fn().mockReturnValue(mockId),
	get: vi.fn().mockReturnValue(mockStub),
};

function makeEnv(overrides: Partial<OpenClawContainerEnv> = {}): OpenClawContainerEnv {
	return {
		CONTAINERS: mockContainersBinding as unknown as OpenClawContainerEnv["CONTAINERS"],
		R2_SKILLS: {} as R2Bucket,
		R2_SESSIONS: {} as R2Bucket,
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		WORKER_URL: "https://moltworker.example.com",
		...overrides,
	};
}

const DEFAULT_PARAMS = {
	sessionId: "sess-001",
	googleReadOnlyToken: "ya29.test-short-lived-token",
};

describe("OpenClawContainer", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("createOpenClawContainer", () => {
		it("starts container DO stub with correct env vars", async () => {
			const env = makeEnv();
			const container = await createOpenClawContainer(env, DEFAULT_PARAMS);

			expect(mockContainersBinding.newUniqueId).toHaveBeenCalled();
			expect(mockContainersBinding.get).toHaveBeenCalledWith(mockId);
			expect(mockStub.start).toHaveBeenCalledWith(
				expect.objectContaining({
					envVars: {
						SESSION_ID: "sess-001",
						OPENCLAW_HOME: "/root/.openclaw",
						OPENAI_BASE_URL: "https://moltworker.example.com/api/sandbox/llm",
						MCP_SERVER_URL: "https://moltworker.example.com/api/mcp",
						SANDBOX_AUTH_TOKEN: "test-sandbox-token",
						OPENAI_API_KEY: "test-sandbox-token",
						GOOGLE_WORKSPACE_CLI_TOKEN: "ya29.test-short-lived-token",
						WORKER_URL: "https://moltworker.example.com",
						GIT_ACCESS_TIER: "write",
					},
				}),
			);
			expect(container).toBeDefined();
			expect(container.id).toBe("container-123");
		});

		it("sets enableInternet to true — container reaches Worker MCP + LLM proxy", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			expect(mockStub.start).toHaveBeenCalledWith(
				expect.objectContaining({
					enableInternet: true,
				}),
			);
		});

		it("throws if CONTAINERS binding is missing", async () => {
			const env = makeEnv({
				CONTAINERS: null as unknown as OpenClawContainerEnv["CONTAINERS"],
			});
			await expect(createOpenClawContainer(env, DEFAULT_PARAMS)).rejects.toThrow(
				"CONTAINERS binding not configured",
			);
		});

		it("throws if WORKER_URL is not HTTPS", async () => {
			const env = makeEnv({ WORKER_URL: "http://insecure.example.com" });
			await expect(createOpenClawContainer(env, DEFAULT_PARAMS)).rejects.toThrow(
				"WORKER_URL must be a valid HTTPS URL",
			);
		});

		it("throws if WORKER_URL is empty", async () => {
			const env = makeEnv({ WORKER_URL: "" });
			await expect(createOpenClawContainer(env, DEFAULT_PARAMS)).rejects.toThrow(
				"WORKER_URL must be a valid HTTPS URL",
			);
		});

		it("wraps container start failure with a descriptive error", async () => {
			mockStub.start.mockRejectedValueOnce(new Error("quota exceeded"));
			const env = makeEnv();
			await expect(createOpenClawContainer(env, DEFAULT_PARAMS)).rejects.toThrow(
				"Failed to spawn OpenClaw container: quota exceeded",
			);
		});

		it("builds OPENAI_BASE_URL from WORKER_URL with trailing slash stripped", async () => {
			const env = makeEnv({ WORKER_URL: "https://moltworker.example.com/" });
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const startCall = mockStub.start.mock.calls[0]?.[0] as { envVars: Record<string, string> };
			expect(startCall.envVars.OPENAI_BASE_URL).toBe(
				"https://moltworker.example.com/api/sandbox/llm",
			);
			expect(startCall.envVars.MCP_SERVER_URL).toBe("https://moltworker.example.com/api/mcp");
			expect(startCall.envVars.WORKER_URL).toBe("https://moltworker.example.com");
		});

		it("OPENAI_API_KEY equals SANDBOX_AUTH_TOKEN — authenticates to Worker LLM proxy", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const startCall = mockStub.start.mock.calls[0]?.[0] as { envVars: Record<string, string> };
			expect(startCall.envVars.OPENAI_API_KEY).toBe(env.SANDBOX_AUTH_TOKEN);
		});

		it("container receives exactly 9 env vars — no more, no less", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const startCall = mockStub.start.mock.calls[0]?.[0] as { envVars: Record<string, string> };
			expect(Object.keys(startCall.envVars)).toHaveLength(9);
		});

		it("GIT_ACCESS_TIER appears in envVars when gitAccessTier param is set", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, {
				...DEFAULT_PARAMS,
				gitAccessTier: "write",
			});

			const startCall = mockStub.start.mock.calls[0]?.[0] as { envVars: Record<string, string> };
			expect(startCall.envVars.GIT_ACCESS_TIER).toBe("write");
		});

		it("GIT_ACCESS_TIER defaults to 'write' when param is omitted", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const startCall = mockStub.start.mock.calls[0]?.[0] as { envVars: Record<string, string> };
			expect(startCall.envVars.GIT_ACCESS_TIER).toBe("write");
		});

		it("includes R2 FUSE credentials when provided — 12 env vars total", async () => {
			const env = makeEnv({
				R2_ACCESS_KEY_ID: "test-r2-access-key",
				R2_SECRET_ACCESS_KEY: "test-r2-secret-key",
				CF_ACCOUNT_ID: "test-cf-account-id",
			});
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const startCall = mockStub.start.mock.calls[0]?.[0] as { envVars: Record<string, string> };
			expect(Object.keys(startCall.envVars)).toHaveLength(12);
			expect(startCall.envVars.AWS_ACCESS_KEY_ID).toBe("test-r2-access-key");
			expect(startCall.envVars.AWS_SECRET_ACCESS_KEY).toBe("test-r2-secret-key");
			expect(startCall.envVars.CF_ACCOUNT_ID).toBe("test-cf-account-id");
		});

		it("includes OTel env vars when OTEL_EXPORTER_OTLP_ENDPOINT is set", async () => {
			const env = makeEnv({
				R2_ACCESS_KEY_ID: "test-r2-access-key",
				R2_SECRET_ACCESS_KEY: "test-r2-secret-key",
				CF_ACCOUNT_ID: "test-cf-account-id",
				OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com/v1",
				OTEL_EXPORTER_OTLP_HEADERS_AUTH: "xaat-test-otel-token",
			});
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const startCall = mockStub.start.mock.calls[0]?.[0] as { envVars: Record<string, string> };
			expect(Object.keys(startCall.envVars)).toHaveLength(14);
			expect(startCall.envVars.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("https://otel.example.com/v1");
			// Raw token — openclaw.json adds "Bearer " prefix
			expect(startCall.envVars.OTEL_EXPORTER_OTLP_HEADERS_AUTH).toBe("xaat-test-otel-token");
		});

		it("omits OTel env vars when endpoint is not set", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const startCall = mockStub.start.mock.calls[0]?.[0] as { envVars: Record<string, string> };
			expect(startCall.envVars).not.toHaveProperty("OTEL_EXPORTER_OTLP_ENDPOINT");
			expect(startCall.envVars).not.toHaveProperty("OTEL_EXPORTER_OTLP_HEADERS_AUTH");
		});

		it("omits OTel auth header when endpoint is not set even if auth is configured", async () => {
			const env = makeEnv({
				OTEL_EXPORTER_OTLP_HEADERS_AUTH: "Bearer orphan-token",
			});
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const startCall = mockStub.start.mock.calls[0]?.[0] as { envVars: Record<string, string> };
			expect(startCall.envVars).not.toHaveProperty("OTEL_EXPORTER_OTLP_ENDPOINT");
			expect(startCall.envVars).not.toHaveProperty("OTEL_EXPORTER_OTLP_HEADERS_AUTH");
		});

		it("never exposes Worker-only secrets to the container", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const startCall = mockStub.start.mock.calls[0]?.[0] as { envVars: Record<string, string> };
			const containerEnv = startCall.envVars;

			// Worker-only secrets must NOT appear
			expect(containerEnv).not.toHaveProperty("ATLASSIAN_API_TOKEN");
			expect(containerEnv).not.toHaveProperty("GRANOLA_API_KEY");
			expect(containerEnv).not.toHaveProperty("BRAVE_SEARCH_KEY");
			expect(containerEnv).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
			expect(containerEnv).not.toHaveProperty("GOOGLE_CLIENT_SECRET");
			expect(containerEnv).not.toHaveProperty("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
			expect(containerEnv).not.toHaveProperty("GOOGLE_REFRESH_TOKEN_READONLY");

			// No real API key patterns in env values
			const envString = JSON.stringify(containerEnv);
			expect(envString).not.toContain("sk-");
			expect(envString).not.toContain("ATATT");
		});

		it("OpenClawContainerEnv type includes required keys and allows optional OTel/R2 keys", () => {
			const env = makeEnv();

			// Required keys always present
			const requiredKeys: (keyof OpenClawContainerEnv)[] = [
				"CONTAINERS",
				"R2_SKILLS",
				"R2_SESSIONS",
				"SANDBOX_AUTH_TOKEN",
				"WORKER_URL",
			];
			expect(Object.keys(env).sort()).toEqual(requiredKeys.sort());

			// Optional keys accepted by the type (R2 + OTel)
			const envWithOptional = makeEnv({
				CF_ACCOUNT_ID: "cf-123",
				R2_ACCESS_KEY_ID: "r2-key",
				R2_SECRET_ACCESS_KEY: "r2-secret",
				OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com/v1",
				OTEL_EXPORTER_OTLP_HEADERS_AUTH: "xaat-test-tok",
			});
			const allKeys = Object.keys(envWithOptional).sort();
			for (const k of requiredKeys) {
				expect(allKeys).toContain(k);
			}
			expect(allKeys).toContain("CF_ACCOUNT_ID");
			expect(allKeys).toContain("R2_ACCESS_KEY_ID");
			expect(allKeys).toContain("R2_SECRET_ACCESS_KEY");
			expect(allKeys).toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
			expect(allKeys).toContain("OTEL_EXPORTER_OTLP_HEADERS_AUTH");
		});

		it("returned container instance has destroy method that calls stub.destroy", async () => {
			const env = makeEnv();
			const container = await createOpenClawContainer(env, DEFAULT_PARAMS);

			await container.destroy();
			expect(mockStub.destroy).toHaveBeenCalled();
		});
	});
});
