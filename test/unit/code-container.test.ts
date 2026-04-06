import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CodeContainerEnv,
	getCodeContainerConfig,
	spawnCodeContainer,
} from "../../src/containers/code-container";

// ---------------------------------------------------------------------------
// Mock data
// ---------------------------------------------------------------------------

const mockStub = {
	start: vi.fn().mockResolvedValue(undefined),
	destroy: vi.fn().mockResolvedValue(undefined),
};

const mockId = {
	toString: () => "code-container-abc",
};

const mockContainersBinding = {
	newUniqueId: vi.fn().mockReturnValue(mockId),
	get: vi.fn().mockReturnValue(mockStub),
};

const mockR2Workspace = {
	put: vi.fn().mockResolvedValue(undefined),
	get: vi.fn().mockResolvedValue(null),
	list: vi.fn().mockResolvedValue({ objects: [] }),
	delete: vi.fn().mockResolvedValue(undefined),
} as unknown as R2Bucket;

function makeEnv(overrides: Partial<CodeContainerEnv> = {}): CodeContainerEnv {
	return {
		CODE_CONTAINERS: mockContainersBinding as unknown as CodeContainerEnv["CODE_CONTAINERS"],
		R2_WORKSPACE: mockR2Workspace,
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		ENVIRONMENT: "development",
		WORKER_URL: "http://localhost:8787",
		CF_ACCOUNT_ID: "test-account-id",
		R2_ACCESS_KEY_ID: "test-access-key",
		R2_SECRET_ACCESS_KEY: "test-secret-key",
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

	it("has defaultSleepAfter = '30m'", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "token-123");
		expect(config.defaultSleepAfter).toBe("30m");
	});

	it("sets ANTHROPIC_BASE_URL to Worker LLM proxy path", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "token-abc");
		expect(config.envVars.ANTHROPIC_BASE_URL).toBe("http://localhost:8787/api/sandbox/llm");
	});

	it("sets ANTHROPIC_API_KEY from sandbox token", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "my-sandbox-token");
		expect(config.envVars.ANTHROPIC_API_KEY).toBe("my-sandbox-token");
	});

	it("sets SANDBOX_AUTH_TOKEN from provided token", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "my-sandbox-token");
		expect(config.envVars.SANDBOX_AUTH_TOKEN).toBe("my-sandbox-token");
	});

	it("sets WORKER_URL from provided base URL", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "token-123");
		expect(config.envVars.WORKER_URL).toBe("http://localhost:8787");
	});

	it("does NOT inject any service credentials", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "token-123");
		const envKeys = Object.keys(config.envVars);
		const forbidden = [
			"OPENAI_API_KEY",
			"ATLASSIAN_API_TOKEN",
			"GRANOLA_API_KEY",
			"BRAVE_SEARCH_KEY",
			"GOOGLE_CLIENT_SECRET",
			"GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
			"TELEGRAM_BOT_TOKEN",
			"CODE_DEPLOY_KEY",
		];
		for (const key of forbidden) {
			expect(envKeys).not.toContain(key);
		}
	});

	it("contains only expected keys in envVars", () => {
		const config = getCodeContainerConfig("http://localhost:8787", "token-123");
		const envJson = JSON.stringify(config.envVars);
		expect(envJson).not.toContain("sk-");
		expect(envJson).not.toContain("ATATT");
	});
});

describe("spawnCodeContainer", () => {
	beforeEach(() => {
		vi.clearAllMocks();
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

	it("starts container DO stub with enableInternet = true", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Add feature", "org/repo");

		expect(mockStub.start).toHaveBeenCalledWith(expect.objectContaining({ enableInternet: true }));
	});

	it("uses envVars key (not env) in start() call", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Fix bug", "org/repo");

		const startCall = mockStub.start.mock.calls[0]?.[0] as {
			envVars: Record<string, string>;
			env?: Record<string, string>;
		};
		expect(startCall.envVars).toBeDefined();
		expect(startCall.env).toBeUndefined();
	});

	it("injects SESSION_ID into container envVars", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Refactor module", "org/repo");

		const startCall = mockStub.start.mock.calls[0]?.[0] as {
			envVars: Record<string, string>;
		};
		expect(startCall.envVars.SESSION_ID).toMatch(/^code-[a-f0-9]{8}$/);
	});

	it("sets ANTHROPIC_API_KEY to SANDBOX_AUTH_TOKEN value", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Fix bug", "org/repo");

		const startCall = mockStub.start.mock.calls[0]?.[0] as {
			envVars: Record<string, string>;
		};
		expect(startCall.envVars.ANTHROPIC_API_KEY).toBe("test-sandbox-token");
	});

	it("sets ANTHROPIC_BASE_URL to Worker LLM proxy", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Fix bug", "org/repo");

		const startCall = mockStub.start.mock.calls[0]?.[0] as {
			envVars: Record<string, string>;
		};
		expect(startCall.envVars.ANTHROPIC_BASE_URL).toBe("http://localhost:8787/api/sandbox/llm");
	});

	it("includes R2 S3 API credentials when available", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Fix bug", "org/repo");

		const startCall = mockStub.start.mock.calls[0]?.[0] as {
			envVars: Record<string, string>;
		};
		expect(startCall.envVars.AWS_ACCESS_KEY_ID).toBe("test-access-key");
		expect(startCall.envVars.AWS_SECRET_ACCESS_KEY).toBe("test-secret-key");
		expect(startCall.envVars.CF_ACCOUNT_ID).toBe("test-account-id");
	});

	it("does NOT inject service credentials into container envVars", async () => {
		const env = makeEnv();
		await spawnCodeContainer(env, "Fix bug", "org/repo");

		const startCall = mockStub.start.mock.calls[0]?.[0] as {
			envVars: Record<string, string>;
		};
		const containerEnv = startCall.envVars;

		expect(containerEnv).not.toHaveProperty("OPENAI_API_KEY");
		expect(containerEnv).not.toHaveProperty("ATLASSIAN_API_TOKEN");
		expect(containerEnv).not.toHaveProperty("GRANOLA_API_KEY");
		expect(containerEnv).not.toHaveProperty("BRAVE_SEARCH_KEY");
		expect(containerEnv).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
		expect(containerEnv).not.toHaveProperty("GOOGLE_CLIENT_SECRET");
		expect(containerEnv).not.toHaveProperty("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
		expect(containerEnv).not.toHaveProperty("CODE_DEPLOY_KEY");
	});

	it("returns containerId and sessionId", async () => {
		const env = makeEnv();
		const result = await spawnCodeContainer(env, "Add tests", "org/repo");

		expect(result.containerId).toBe("code-container-abc");
		expect(result.sessionId).toMatch(/^code-[a-f0-9]{8}$/);
	});

	it("throws if CODE_CONTAINERS binding is missing", async () => {
		const env = makeEnv({
			CODE_CONTAINERS: null as unknown as CodeContainerEnv["CODE_CONTAINERS"],
		});
		await expect(spawnCodeContainer(env, "Fix bug", "org/repo")).rejects.toThrow(
			"CODE_CONTAINERS binding not configured",
		);
	});

	it("wraps container start failure with descriptive error", async () => {
		mockStub.start.mockRejectedValueOnce(new Error("quota exceeded"));
		const env = makeEnv();
		await expect(spawnCodeContainer(env, "Fix bug", "org/repo")).rejects.toThrow(
			"Failed to spawn code container: quota exceeded",
		);
	});
});
