import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CodeContainerEnv,
	type ContainerInstance,
	getCodeContainerConfig,
	spawnCodeContainer,
} from "../../src/containers/code-container";

// ---------------------------------------------------------------------------
// Mock data
// ---------------------------------------------------------------------------

const mockContainer: ContainerInstance = {
	id: "code-container-abc",
	status: "running",
	exec: vi.fn(),
	destroy: vi.fn(),
};

const mockContainersBinding = {
	create: vi.fn().mockResolvedValue(mockContainer),
};

const mockR2Workspace = {
	put: vi.fn().mockResolvedValue(undefined),
	get: vi.fn().mockResolvedValue(null),
	list: vi.fn().mockResolvedValue({ objects: [] }),
	delete: vi.fn().mockResolvedValue(undefined),
} as unknown as R2Bucket;

function makeEnv(overrides: Partial<CodeContainerEnv> = {}): CodeContainerEnv {
	return {
		CONTAINERS: mockContainersBinding as unknown as CodeContainerEnv["CONTAINERS"],
		R2_WORKSPACE: mockR2Workspace,
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		OPENAI_API_KEY: "sk-test-key-never-forwarded",
		ENVIRONMENT: "development",
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getCodeContainerConfig", () => {
	it("has enableInternet = true (needed for npm/pip/git)", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "token-123");
		expect(config.enableInternet).toBe(true);
	});

	it("has defaultSleepAfter = '10m'", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "token-123");
		expect(config.defaultSleepAfter).toBe("10m");
	});

	it("sets OPENAI_BASE_URL to Worker LLM proxy path", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "token-abc");
		expect(config.env.OPENAI_BASE_URL).toBe("http://localhost:8787/api/sandbox/llm");
	});

	it("sets SANDBOX_AUTH_TOKEN from provided token", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "my-sandbox-token");
		expect(config.env.SANDBOX_AUTH_TOKEN).toBe("my-sandbox-token");
	});

	it("does NOT inject any service credentials", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "token-123");
		const envKeys = Object.keys(config.env);
		const forbidden = [
			"ATLASSIAN_API_TOKEN",
			"GRANOLA_API_KEY",
			"BRAVE_SEARCH_KEY",
			"GOOGLE_CLIENT_SECRET",
			"GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
			"TELEGRAM_BOT_TOKEN",
			"OPENAI_API_KEY",
		];
		for (const key of forbidden) {
			expect(envKeys).not.toContain(key);
		}
	});

	it("injects only OPENAI_BASE_URL and SANDBOX_AUTH_TOKEN", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "token-123");
		expect(config.env.OPENAI_BASE_URL).toBeTruthy();
		expect(config.env.SANDBOX_AUTH_TOKEN).toBeTruthy();
		// No other secrets
		const envJson = JSON.stringify(config.env);
		expect(envJson).not.toContain("sk-");
		expect(envJson).not.toContain("ATATT");
	});
});

describe("spawnCodeContainer", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockContainersBinding.create.mockResolvedValue(mockContainer);
	});

	it("writes task prompt to R2_WORKSPACE before spawning", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Fix the parser bug", "org/repo");

		const putCalls = (mockR2Workspace.put as ReturnType<typeof vi.fn>).mock.calls;
		const promptCall = putCalls.find(
			(c: unknown[]) => typeof c[0] === "string" && (c[0] as string).endsWith("/.task/prompt.md"),
		);
		expect(promptCall).toBeDefined();
		expect(promptCall?.[1]).toBe("Fix the parser bug");
	});

	it("writes repo.json to R2_WORKSPACE before spawning", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Add tests", "myorg/myrepo");

		const putCalls = (mockR2Workspace.put as ReturnType<typeof vi.fn>).mock.calls;
		const repoCall = putCalls.find(
			(c: unknown[]) => typeof c[0] === "string" && (c[0] as string).endsWith("/.task/repo.json"),
		);
		expect(repoCall).toBeDefined();
		const repoData = JSON.parse(repoCall?.[1] as string) as { repo: string; cloneUrl: string };
		expect(repoData.repo).toBe("myorg/myrepo");
		expect(repoData.cloneUrl).toBe("https://github.com/myorg/myrepo.git");
	});

	it("spawns container with enableInternet = true", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Add feature", "org/repo");

		expect(mockContainersBinding.create).toHaveBeenCalledWith(
			expect.objectContaining({ enableInternet: true }),
		);
	});

	it("mounts R2_WORKSPACE to /root/workspace", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Add feature", "org/repo");

		expect(mockContainersBinding.create).toHaveBeenCalledWith(
			expect.objectContaining({
				mounts: expect.arrayContaining([
					expect.objectContaining({
						bucket: env.R2_WORKSPACE,
						path: "/root/workspace",
					}),
				]),
			}),
		);
	});

	it("injects SESSION_ID into container env", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Refactor module", "org/repo");

		const createCall = mockContainersBinding.create.mock.calls[0]?.[0] as {
			env: Record<string, string>;
		};
		expect(createCall.env.SESSION_ID).toMatch(/^code-[a-f0-9]{8}$/);
	});

	it("does NOT inject service credentials into container env", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Fix bug", "org/repo");

		const createCall = mockContainersBinding.create.mock.calls[0]?.[0] as {
			env: Record<string, string>;
		};
		const containerEnv = createCall.env;

		expect(containerEnv).not.toHaveProperty("OPENAI_API_KEY");
		expect(containerEnv).not.toHaveProperty("ATLASSIAN_API_TOKEN");
		expect(containerEnv).not.toHaveProperty("GRANOLA_API_KEY");
		expect(containerEnv).not.toHaveProperty("BRAVE_SEARCH_KEY");
		expect(containerEnv).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
		expect(containerEnv).not.toHaveProperty("GOOGLE_CLIENT_SECRET");
		expect(containerEnv).not.toHaveProperty("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");

		const envString = JSON.stringify(containerEnv);
		expect(envString).not.toContain("sk-test-key-never-forwarded");
	});

	it("returns containerId and sessionId", async () => {
		const env = makeEnv();
		const result = await spawnCodeContainer(env, "Add tests", "org/repo");

		expect(result.containerId).toBe("code-container-abc");
		expect(result.sessionId).toMatch(/^code-[a-f0-9]{8}$/);
	});

	it("throws if CONTAINERS binding is missing", async () => {
		const env = makeEnv({ CONTAINERS: null as unknown as CodeContainerEnv["CONTAINERS"] });
		await expect(spawnCodeContainer(env, "Fix bug", "org/repo")).rejects.toThrow(
			"CONTAINERS binding not configured",
		);
	});

	it("wraps container creation failure with descriptive error", async () => {
		mockContainersBinding.create.mockRejectedValueOnce(new Error("quota exceeded"));
		const env = makeEnv();
		await expect(spawnCodeContainer(env, "Fix bug", "org/repo")).rejects.toThrow(
			"Failed to spawn code container: quota exceeded",
		);
	});
});
