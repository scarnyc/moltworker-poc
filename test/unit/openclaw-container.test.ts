import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ContainerInstance,
	type OpenClawContainerEnv,
	createOpenClawContainer,
} from "../../src/container/openclaw-container";

// Mock the Containers API since it's not available in test
const mockContainer: ContainerInstance = {
	id: "container-123",
	status: "running",
	exec: vi.fn(),
	destroy: vi.fn(),
};

const mockContainersBinding = {
	create: vi.fn().mockResolvedValue(mockContainer),
	get: vi.fn().mockResolvedValue(mockContainer),
	list: vi.fn().mockResolvedValue([mockContainer]),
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
		it("creates container with correct image and 7 env vars", async () => {
			const env = makeEnv();
			const container = await createOpenClawContainer(env, DEFAULT_PARAMS);

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					image: "moltworker-openclaw:latest",
					env: {
						SESSION_ID: "sess-001",
						OPENCLAW_HOME: "/root/.openclaw",
						OPENAI_BASE_URL: "https://moltworker.example.com/api/sandbox/llm",
						MCP_SERVER_URL: "https://moltworker.example.com/api/mcp",
						SANDBOX_AUTH_TOKEN: "test-sandbox-token",
						OPENAI_API_KEY: "placeholder",
						GOOGLE_WORKSPACE_CLI_TOKEN: "ya29.test-short-lived-token",
					},
				}),
			);
			expect(container).toBeDefined();
			expect(container.id).toBe("container-123");
		});

		it("sets enableInternet to true — container reaches Worker MCP + LLM proxy", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					enableInternet: true,
				}),
			);
		});

		it("sets defaultSleepAfter to 10 minutes", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					defaultSleepAfter: "10m",
				}),
			);
		});

		it("mounts R2 skills bucket at /root/skills", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					mounts: expect.arrayContaining([
						expect.objectContaining({
							bucket: env.R2_SKILLS,
							path: "/root/skills",
						}),
					]),
				}),
			);
		});

		it("mounts R2 sessions bucket at /root/.sessions", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					mounts: expect.arrayContaining([
						expect.objectContaining({
							bucket: env.R2_SESSIONS,
							path: "/root/.sessions",
						}),
					]),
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

		it("wraps container creation failure with a descriptive error", async () => {
			mockContainersBinding.create.mockRejectedValueOnce(new Error("quota exceeded"));
			const env = makeEnv();
			await expect(createOpenClawContainer(env, DEFAULT_PARAMS)).rejects.toThrow(
				"Failed to spawn OpenClaw container: quota exceeded",
			);
		});

		it("builds OPENAI_BASE_URL from WORKER_URL with trailing slash stripped", async () => {
			const env = makeEnv({ WORKER_URL: "https://moltworker.example.com/" });
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const createCall = mockContainersBinding.create.mock.calls[0]?.[0];
			const containerEnv = createCall.env as Record<string, string>;
			expect(containerEnv.OPENAI_BASE_URL).toBe("https://moltworker.example.com/api/sandbox/llm");
			expect(containerEnv.MCP_SERVER_URL).toBe("https://moltworker.example.com/api/mcp");
		});

		it("OPENAI_API_KEY is always 'placeholder' — never the real key", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const createCall = mockContainersBinding.create.mock.calls[0]?.[0];
			const containerEnv = createCall.env as Record<string, string>;
			expect(containerEnv.OPENAI_API_KEY).toBe("placeholder");
		});

		it("container receives exactly 7 env vars — no more, no less", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const createCall = mockContainersBinding.create.mock.calls[0]?.[0];
			const containerEnv = createCall.env as Record<string, string>;
			expect(Object.keys(containerEnv)).toHaveLength(7);
		});

		it("never exposes Worker-only secrets to the container", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, DEFAULT_PARAMS);

			const createCall = mockContainersBinding.create.mock.calls[0]?.[0];
			const containerEnv = createCall.env as Record<string, string>;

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

		it("OpenClawContainerEnv type includes SANDBOX_AUTH_TOKEN and WORKER_URL", () => {
			const env = makeEnv();
			type EnvKeys = keyof OpenClawContainerEnv;

			const allowedKeys: EnvKeys[] = [
				"CONTAINERS",
				"R2_SKILLS",
				"R2_SESSIONS",
				"SANDBOX_AUTH_TOKEN",
				"WORKER_URL",
			];
			expect(Object.keys(env).sort()).toEqual(allowedKeys.sort());
		});
	});
});
