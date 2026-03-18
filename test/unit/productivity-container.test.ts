import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ContainerEnv,
	type ContainerInstance,
	createProductivityContainer,
} from "../../src/container/productivity-container";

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

function makeEnv(overrides: Partial<ContainerEnv> = {}): ContainerEnv {
	return {
		CONTAINERS: mockContainersBinding as unknown as ContainerEnv["CONTAINERS"],
		R2_SKILLS: {} as R2Bucket,
		R2_SESSIONS: {} as R2Bucket,
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		OPENAI_API_KEY: "sk-test-key",
		AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/account/gateway",
		TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
		TELEGRAM_CHAT_ID: "12345",
		ENVIRONMENT: "development",
		...overrides,
	};
}

describe("ProductivityContainer", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("createProductivityContainer", () => {
		it("creates container with correct image and env vars", async () => {
			const env = makeEnv();
			const container = await createProductivityContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.fresh-token",
			});

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					image: "moltworker-productivity:latest",
					env: expect.objectContaining({
						OPENAI_BASE_URL: expect.stringContaining("/api/sandbox/llm"),
						MCP_SERVER_URL: expect.stringContaining("/api/mcp"),
						SANDBOX_AUTH_TOKEN: "test-sandbox-token",
						GOOGLE_WORKSPACE_CLI_TOKEN: "ya29.fresh-token",
					}),
				}),
			);
			expect(container).toBeDefined();
			expect(container.id).toBe("container-123");
		});

		it("sets enableInternet to false — container is offline, all egress through Worker proxy", async () => {
			const env = makeEnv();
			await createProductivityContainer(env, {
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
			await createProductivityContainer(env, {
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
			await createProductivityContainer(env, {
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
			await createProductivityContainer(env, {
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
			const env = makeEnv({ CONTAINERS: null as unknown as ContainerEnv["CONTAINERS"] });
			await expect(
				createProductivityContainer(env, {
					sessionId: "sess-001",
					googleReadOnlyToken: "ya29.token",
				}),
			).rejects.toThrow("CONTAINERS binding not configured");
		});

		it("wraps container creation failure with a descriptive error", async () => {
			mockContainersBinding.create.mockRejectedValueOnce(new Error("quota exceeded"));
			const env = makeEnv();
			await expect(
				createProductivityContainer(env, {
					sessionId: "sess-001",
					googleReadOnlyToken: "ya29.token",
				}),
			).rejects.toThrow("Failed to spawn productivity container: quota exceeded");
		});

		it("never exposes long-lived secrets to container", async () => {
			const env = makeEnv();
			await createProductivityContainer(env, {
				sessionId: "sess-001",
				googleReadOnlyToken: "ya29.token",
			});

			const createCall = mockContainersBinding.create.mock.calls[0]?.[0];
			const containerEnv = createCall.env as Record<string, string>;

			// These secrets must NEVER appear in container env
			expect(containerEnv).not.toHaveProperty("OPENAI_API_KEY");
			expect(containerEnv).not.toHaveProperty("ATLASSIAN_API_TOKEN");
			expect(containerEnv).not.toHaveProperty("GRANOLA_API_KEY");
			expect(containerEnv).not.toHaveProperty("BRAVE_SEARCH_KEY");
			expect(containerEnv).not.toHaveProperty("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
			expect(containerEnv).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
			expect(containerEnv).not.toHaveProperty("GOOGLE_CLIENT_SECRET");

			// Only these env vars should be present
			const envString = JSON.stringify(containerEnv);
			expect(envString).not.toContain("sk-");
			expect(envString).not.toContain("ATATT");
		});
	});
});
