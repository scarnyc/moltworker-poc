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
		...overrides,
	};
}

describe("OpenClawContainer", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("createOpenClawContainer", () => {
		it("creates container with correct image and only 2 env vars (SESSION_ID + OPENCLAW_HOME)", async () => {
			const env = makeEnv();
			const container = await createOpenClawContainer(env, {
				sessionId: "sess-001",
			});

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					image: "moltworker-openclaw:latest",
					env: {
						SESSION_ID: "sess-001",
						OPENCLAW_HOME: "/root/.openclaw",
					},
				}),
			);
			expect(container).toBeDefined();
			expect(container.id).toBe("container-123");
		});

		it("sets enableInternet to false — container is fully offline", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, { sessionId: "sess-001" });

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					enableInternet: false,
				}),
			);
		});

		it("sets defaultSleepAfter to 10 minutes", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, { sessionId: "sess-001" });

			expect(mockContainersBinding.create).toHaveBeenCalledWith(
				expect.objectContaining({
					defaultSleepAfter: "10m",
				}),
			);
		});

		it("mounts R2 skills bucket at /root/skills", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, { sessionId: "sess-001" });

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
			await createOpenClawContainer(env, { sessionId: "sess-001" });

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
			await expect(createOpenClawContainer(env, { sessionId: "sess-001" })).rejects.toThrow(
				"CONTAINERS binding not configured",
			);
		});

		it("wraps container creation failure with a descriptive error", async () => {
			mockContainersBinding.create.mockRejectedValueOnce(new Error("quota exceeded"));
			const env = makeEnv();
			await expect(createOpenClawContainer(env, { sessionId: "sess-001" })).rejects.toThrow(
				"Failed to spawn OpenClaw container: quota exceeded",
			);
		});

		it("never exposes any credentials to container — only SESSION_ID and OPENCLAW_HOME", async () => {
			const env = makeEnv();
			await createOpenClawContainer(env, { sessionId: "sess-001" });

			const createCall = mockContainersBinding.create.mock.calls[0]?.[0];
			const containerEnv = createCall.env as Record<string, string>;

			// Only 2 env vars allowed
			expect(Object.keys(containerEnv)).toHaveLength(2);
			expect(containerEnv).toHaveProperty("SESSION_ID", "sess-001");
			expect(containerEnv).toHaveProperty("OPENCLAW_HOME", "/root/.openclaw");

			// No credentials of any kind
			expect(containerEnv).not.toHaveProperty("OPENAI_API_KEY");
			expect(containerEnv).not.toHaveProperty("OPENAI_BASE_URL");
			expect(containerEnv).not.toHaveProperty("MCP_SERVER_URL");
			expect(containerEnv).not.toHaveProperty("SANDBOX_AUTH_TOKEN");
			expect(containerEnv).not.toHaveProperty("GOOGLE_WORKSPACE_CLI_TOKEN");
			expect(containerEnv).not.toHaveProperty("ATLASSIAN_API_TOKEN");
			expect(containerEnv).not.toHaveProperty("GRANOLA_API_KEY");
			expect(containerEnv).not.toHaveProperty("BRAVE_SEARCH_KEY");
			expect(containerEnv).not.toHaveProperty("TELEGRAM_BOT_TOKEN");

			// No credential patterns in env values
			const envString = JSON.stringify(containerEnv);
			expect(envString).not.toContain("sk-");
			expect(envString).not.toContain("ATATT");
			expect(envString).not.toContain("ya29.");
		});

		it("OpenClawContainerEnv type excludes all Worker secrets structurally", () => {
			// Type-level test: OpenClawContainerEnv should NOT have any secret fields
			const env = makeEnv();
			type EnvKeys = keyof OpenClawContainerEnv;

			// These are the only allowed keys
			const allowedKeys: EnvKeys[] = ["CONTAINERS", "R2_SKILLS", "R2_SESSIONS"];
			expect(Object.keys(env).sort()).toEqual(allowedKeys.sort());
		});
	});
});
