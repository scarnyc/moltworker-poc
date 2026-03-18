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
		AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/account/gateway",
		TELEGRAM_CHAT_ID: "12345",
		ENVIRONMENT: "development",
		WORKER_URL: "http://localhost:8787",
		...overrides,
	};
}

describe("OpenClawContainer", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("createOpenClawContainer", () => {
		it("creates container with correct image and env vars", async () => {
			const env = makeEnv();
			const container = await createOpenClawContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.fresh-token",
			});

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					image: "moltworker-openclaw:latest",
					env: expect.objectContaining({
						OPENAI_BASE_URL: expect.stringContaining("/api/sandbox/llm"),
						MCP_SERVER_URL: expect.stringContaining("/api/mcp"),
						SANDBOX_AUTH_TOKEN: "test-sandbox-token",
						GOOGLE_WORKSPACE_CLI_TOKEN: "ya29.fresh-token",
						OPENAI_API_KEY: "placeholder",
					}),
				}),
			);
			expect(container).toBeDefined();
			expect(container.id).toBe("container-123");
		});

		it("sets enableInternet to false — container is offline, all egress through Worker proxy", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.token",
			});

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					enableInternet: false,
				}),
			);
		});

		it("sets defaultSleepAfter to 10 minutes", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.token",
			});

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					defaultSleepAfter: "10m",
				}),
			);
		});

		it("mounts R2 skills bucket at /root/skills", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.token",
			});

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
			await createOpenClawContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.token",
			});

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
			await expect(
				createOpenClawContainer(env, {
					sessionId: "sess-001",
					googleReadOnlyToken: "ya29.token",
				}),
			).rejects.toThrow("CONTAINERS binding not configured");
		});

		it("wraps container creation failure with a descriptive error", async () => {
			mockContainersBinding.create.mockRejectedValueOnce(new Error("quota exceeded"));
			const env = makeEnv();
			await expect(
				createOpenClawContainer(env, {
					sessionId: "sess-001",
					googleReadOnlyToken: "ya29.token",
				}),
			).rejects.toThrow("Failed to spawn OpenClaw container: quota exceeded");
		});

		it("sets OPENAI_API_KEY to placeholder — real key injected by Worker LLM proxy", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.token",
			});

			const createCall = mockContainersBinding.create.mock.calls[0]?.[0];
			const containerEnv = createCall.env as Record<string, string>;
			expect(containerEnv.OPENAI_API_KEY).toBe("placeholder");
		});

		it("never exposes long-lived secrets to container — type excludes Worker-only secrets", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.token",
			});

			const createCall = mockContainersBinding.create.mock.calls[0]?.[0];
			const containerEnv = createCall.env as Record<string, string>;

			// These secrets must NEVER appear in container env
			expect(containerEnv).not.toHaveProperty("ATLASSIAN_API_TOKEN");
			expect(containerEnv).not.toHaveProperty("GRANOLA_API_KEY");
			expect(containerEnv).not.toHaveProperty("BRAVE_SEARCH_KEY");
			expect(containerEnv).not.toHaveProperty("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
			expect(containerEnv).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
			expect(containerEnv).not.toHaveProperty("GOOGLE_CLIENT_SECRET");

			// OPENAI_API_KEY is present but only as "placeholder"
			expect(containerEnv.OPENAI_API_KEY).toBe("placeholder");

			// No real key patterns should be present
			const envString = JSON.stringify(containerEnv);
			expect(envString).not.toContain("sk-");
			expect(envString).not.toContain("ATATT");
		});

		it("uses WORKER_URL from env for base URL construction", async () => {
			const env = makeEnv({ WORKER_URL: "https://moltworker.example.workers.dev" });
			await createOpenClawContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.token",
			});

			const createCall = mockContainersBinding.create.mock.calls[0]?.[0];
			const containerEnv = createCall.env as Record<string, string>;
			expect(containerEnv.OPENAI_BASE_URL).toBe(
				"https://moltworker.example.workers.dev/api/sandbox/llm",
			);
			expect(containerEnv.MCP_SERVER_URL).toBe("https://moltworker.example.workers.dev/api/mcp");
		});
	});
});
