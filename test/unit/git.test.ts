import { describe, expect, it, vi } from "vitest";
import { executeGitPush, githubApi, parsePatchFilePaths } from "../../src/handlers/code-delegation";
import { GitPushSchema, gitPush, gitPushTool } from "../../src/tools/git";
import type { Env } from "../../src/types";

// ---------------------------------------------------------------------------
// parsePatchFilePaths
// ---------------------------------------------------------------------------

describe("parsePatchFilePaths", () => {
	it("parses a single-file addition", () => {
		const patch = [
			"diff --git a/src/new.ts b/src/new.ts",
			"new file mode 100644",
			"index 0000000..abc1234",
			"--- /dev/null",
			"+++ b/src/new.ts",
			"@@ -0,0 +1,3 @@",
			"+export const x = 1;",
		].join("\n");

		const result = parsePatchFilePaths(patch);
		expect(result.entries).toEqual([{ path: "src/new.ts", type: "add" }]);
		expect(result.rejectedCount).toBe(0);
	});

	it("parses a single-file modification", () => {
		const patch = [
			"diff --git a/src/existing.ts b/src/existing.ts",
			"index abc1234..def5678 100644",
			"--- a/src/existing.ts",
			"+++ b/src/existing.ts",
			"@@ -1,3 +1,5 @@",
			" existing line",
			"-removed line",
			"+added line",
		].join("\n");

		const result = parsePatchFilePaths(patch);
		expect(result.entries).toEqual([{ path: "src/existing.ts", type: "modify" }]);
	});

	it("parses a file deletion", () => {
		const patch = [
			"diff --git a/src/old.ts b/src/old.ts",
			"deleted file mode 100644",
			"index abc1234..0000000",
			"--- a/src/old.ts",
			"+++ /dev/null",
			"@@ -1,3 +0,0 @@",
			"-const old = true;",
		].join("\n");

		const result = parsePatchFilePaths(patch);
		expect(result.entries).toEqual([{ path: "src/old.ts", type: "delete" }]);
	});

	it("parses multi-file patch with mixed types", () => {
		const patch = [
			"diff --git a/src/a.ts b/src/a.ts",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/src/a.ts",
			"@@ -0,0 +1 @@",
			"+new file",
			"diff --git a/src/b.ts b/src/b.ts",
			"index 111..222 100644",
			"--- a/src/b.ts",
			"+++ b/src/b.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
			"diff --git a/src/c.ts b/src/c.ts",
			"deleted file mode 100644",
			"--- a/src/c.ts",
			"+++ /dev/null",
			"@@ -1 +0,0 @@",
			"-gone",
		].join("\n");

		const result = parsePatchFilePaths(patch);
		expect(result.entries).toEqual([
			{ path: "src/a.ts", type: "add" },
			{ path: "src/b.ts", type: "modify" },
			{ path: "src/c.ts", type: "delete" },
		]);
	});

	it("skips binary files", () => {
		const patch = [
			"diff --git a/image.png b/image.png",
			"new file mode 100644",
			"Binary files /dev/null and b/image.png differ",
			"diff --git a/src/code.ts b/src/code.ts",
			"index 111..222 100644",
			"--- a/src/code.ts",
			"+++ b/src/code.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n");

		const result = parsePatchFilePaths(patch);
		expect(result.entries).toEqual([{ path: "src/code.ts", type: "modify" }]);
	});

	it("rejects path traversal (../) in file paths", () => {
		const patch = [
			"diff --git a/../../etc/passwd b/../../etc/passwd",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/../../etc/passwd",
			"@@ -0,0 +1 @@",
			"+malicious",
		].join("\n");

		const result = parsePatchFilePaths(patch);
		expect(result.entries).toEqual([]);
		expect(result.rejectedCount).toBe(1);
	});

	it("rejects absolute paths in file paths", () => {
		const patch = [
			"diff --git a//etc/passwd b//etc/passwd",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b//etc/passwd",
			"@@ -0,0 +1 @@",
			"+malicious",
		].join("\n");

		const result = parsePatchFilePaths(patch);
		expect(result.entries).toEqual([]);
		expect(result.rejectedCount).toBe(1);
	});

	it("rejects paths with null bytes", () => {
		const patch = "diff --git a/src/file\x00.ts b/src/file\x00.ts\nindex 111..222 100644\n";
		const result = parsePatchFilePaths(patch);
		expect(result.entries).toEqual([]);
		expect(result.rejectedCount).toBe(1);
	});

	it("returns empty for empty patch", () => {
		const result = parsePatchFilePaths("");
		expect(result.entries).toEqual([]);
		expect(result.rejectedCount).toBe(0);
	});

	it("returns empty for non-diff content", () => {
		const result = parsePatchFilePaths("just some text\nnothing useful");
		expect(result.entries).toEqual([]);
		expect(result.rejectedCount).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// githubApi (unit)
// ---------------------------------------------------------------------------

describe("githubApi", () => {
	it("throws descriptive error on 401 without leaking token", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			status: 401,
			text: async () => "Bad credentials",
		});

		try {
			await expect(
				githubApi("GET", "/repos/org/repo/git/ref/heads/main", "ghp_secret_token"),
			).rejects.toThrow("GitHub API authentication failed — check CODE_DEPLOY_KEY");

			// Verify token is NOT in the error message
			try {
				await githubApi("GET", "/repos/org/repo/git/ref/heads/main", "ghp_secret_token");
			} catch (e) {
				expect((e as Error).message).not.toContain("ghp_secret_token");
			}
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("throws descriptive error on 404", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			status: 404,
			text: async () => "Not Found",
		});

		try {
			await expect(
				githubApi("GET", "/repos/org/repo/git/ref/heads/nonexistent", "token"),
			).rejects.toThrow("GitHub resource not found");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("throws with hint on 422 non-fast-forward", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			status: 422,
			text: async () => '{"message":"Update is not a fast forward"}',
		});

		try {
			await expect(
				githubApi("PATCH", "/repos/org/repo/git/refs/heads/main", "token", {
					sha: "abc",
				}),
			).rejects.toThrow("branch has diverged, pull latest first");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("happy path: returns parsed JSON on success", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ object: { sha: "abc123" } }),
		});

		try {
			const result = await githubApi<{ object: { sha: string } }>(
				"GET",
				"/repos/org/repo/git/ref/heads/main",
				"ghp_test",
			);
			expect(result.object.sha).toBe("abc123");

			// Verify auth header is set correctly
			const fetchCall = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [
				string,
				RequestInit,
			];
			expect(fetchCall[1].headers).toEqual(
				expect.objectContaining({ Authorization: "Bearer ghp_test" }),
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("throws on 403 rate limit", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			status: 403,
			text: async () => '{"message":"API rate limit exceeded"}',
		});

		try {
			await expect(githubApi("GET", "/repos/org/repo/git/ref/heads/main", "token")).rejects.toThrow(
				"rate limit exceeded",
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("throws on 403 permission denied with details", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			status: 403,
			text: async () => '{"message":"Resource not accessible by integration"}',
		});

		try {
			await expect(githubApi("GET", "/repos/org/repo/git/ref/heads/main", "token")).rejects.toThrow(
				"permission denied",
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("throws on generic error (500) with errorBody excerpt", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			status: 500,
			text: async () => "Internal Server Error",
		});

		try {
			await expect(githubApi("GET", "/repos/org/repo/git/ref/heads/main", "token")).rejects.toThrow(
				"GitHub API error 500",
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("throws contextual error on network failure", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockRejectedValue(new Error("Failed to fetch"));

		try {
			await expect(githubApi("GET", "/repos/org/repo/git/ref/heads/main", "token")).rejects.toThrow(
				"GitHub API network error",
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("throws contextual error on non-JSON 200 response", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => {
				throw new SyntaxError("Unexpected token <");
			},
		});

		try {
			await expect(githubApi("GET", "/repos/org/repo/git/ref/heads/main", "token")).rejects.toThrow(
				"non-JSON response",
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

// ---------------------------------------------------------------------------
// git_push tool definition
// ---------------------------------------------------------------------------

describe("git_push MCP tool", () => {
	describe("tool definition", () => {
		it("has correct name", () => {
			expect(gitPushTool.name).toBe("git_push");
		});

		it("has a description", () => {
			expect(gitPushTool.description).toBeTruthy();
			expect(gitPushTool.description).toContain("HITL confirmation");
		});

		it("is marked as requiresHitl: true", () => {
			expect(gitPushTool.requiresHitl).toBe(true);
		});

		it("has credentialKey set to CODE_DEPLOY_KEY", () => {
			expect(gitPushTool.credentialKey).toBe("CODE_DEPLOY_KEY");
		});
	});

	describe("GitPushSchema", () => {
		it("validates correct input", () => {
			const result = GitPushSchema.safeParse({
				repo: "myorg/myrepo",
				branch: "feature/MW-42-new-tool",
				sessionId: "abc-123",
				commitMessage: "feat: add git_push tool",
			});
			expect(result.success).toBe(true);
		});

		it("rejects invalid repo format — special characters", () => {
			const result = GitPushSchema.safeParse({
				repo: "bad repo!",
				branch: "main",
				sessionId: "abc-123",
				commitMessage: "test",
			});
			expect(result.success).toBe(false);
		});

		it("rejects empty repo", () => {
			const result = GitPushSchema.safeParse({
				repo: "",
				branch: "main",
				sessionId: "abc-123",
				commitMessage: "test",
			});
			expect(result.success).toBe(false);
		});

		it("rejects invalid branch format — special characters", () => {
			const result = GitPushSchema.safeParse({
				repo: "org/repo",
				branch: "bad branch!",
				sessionId: "abc-123",
				commitMessage: "test",
			});
			expect(result.success).toBe(false);
		});

		it("rejects empty branch", () => {
			const result = GitPushSchema.safeParse({
				repo: "org/repo",
				branch: "",
				sessionId: "abc-123",
				commitMessage: "test",
			});
			expect(result.success).toBe(false);
		});

		it("rejects invalid sessionId format — special characters", () => {
			const result = GitPushSchema.safeParse({
				repo: "org/repo",
				branch: "feature/test",
				sessionId: "bad session id!",
				commitMessage: "test",
			});
			expect(result.success).toBe(false);
		});

		it("rejects empty commitMessage", () => {
			const result = GitPushSchema.safeParse({
				repo: "org/repo",
				branch: "feature/test",
				sessionId: "abc-123",
				commitMessage: "",
			});
			expect(result.success).toBe(false);
		});

		it("rejects commitMessage exceeding 500 chars", () => {
			const result = GitPushSchema.safeParse({
				repo: "org/repo",
				branch: "feature/test",
				sessionId: "abc-123",
				commitMessage: "a".repeat(501),
			});
			expect(result.success).toBe(false);
		});

		it("accepts valid branch with slashes and dots", () => {
			const result = GitPushSchema.safeParse({
				repo: "org/repo.name",
				branch: "feature/MW-42/sub-branch",
				sessionId: "session_123-abc",
				commitMessage: "fix: something",
			});
			expect(result.success).toBe(true);
		});
	});

	describe("handler", () => {
		it("throws when patch file is not found in R2", async () => {
			const mockR2Workspace = {
				get: vi.fn().mockResolvedValue(null),
			};
			const mockDB = {};

			const env = {
				DB: mockDB as unknown,
				R2_WORKSPACE: mockR2Workspace as unknown,
				CODE_DEPLOY_KEY: "test-deploy-key",
			} as Parameters<typeof gitPush>[1];

			await expect(
				gitPush(
					{
						repo: "org/repo",
						branch: "feature/test",
						sessionId: "session-1",
						commitMessage: "test commit",
					},
					env,
				),
			).rejects.toThrow("Patch file not found");
		});

		it("throws when patch exceeds size cap", async () => {
			const bigPatch = "a".repeat(1_048_577); // > 1MB
			const mockR2Workspace = {
				get: vi.fn().mockResolvedValue({
					text: vi.fn().mockResolvedValue(bigPatch),
				}),
			};
			const mockDB = {};

			const env = {
				DB: mockDB as unknown,
				R2_WORKSPACE: mockR2Workspace as unknown,
				CODE_DEPLOY_KEY: "test-deploy-key",
			} as Parameters<typeof gitPush>[1];

			await expect(
				gitPush(
					{
						repo: "org/repo",
						branch: "feature/test",
						sessionId: "session-1",
						commitMessage: "test commit",
					},
					env,
				),
			).rejects.toThrow("Patch exceeds size cap");
		});

		it("throws when patch contains credential patterns", async () => {
			const patchWithCreds = "diff --git a/file.ts b/file.ts\n+AKIAIOSFODNN7EXAMPLE\n";
			const mockR2Workspace = {
				get: vi.fn().mockResolvedValue({
					text: vi.fn().mockResolvedValue(patchWithCreds),
				}),
			};
			const mockDB = {};

			const env = {
				DB: mockDB as unknown,
				R2_WORKSPACE: mockR2Workspace as unknown,
				CODE_DEPLOY_KEY: "test-deploy-key",
			} as Parameters<typeof gitPush>[1];

			await expect(
				gitPush(
					{
						repo: "org/repo",
						branch: "feature/test",
						sessionId: "session-1",
						commitMessage: "test commit",
					},
					env,
				),
			).rejects.toThrow("credential patterns");
		});

		it("happy path: reads patch, calls executeGitPush, returns pushed status", async () => {
			const originalFetch = globalThis.fetch;
			// Mock GitHub API
			globalThis.fetch = vi.fn().mockImplementation(async (url: string, opts?: RequestInit) => {
				const method = opts?.method ?? "GET";
				if (method === "GET" && String(url).includes("/git/ref/"))
					return { ok: true, status: 200, json: async () => ({ object: { sha: "h1" } }) };
				if (method === "GET" && String(url).includes("/git/commits/"))
					return { ok: true, status: 200, json: async () => ({ tree: { sha: "t1" } }) };
				if (method === "POST" && String(url).includes("/git/blobs"))
					return { ok: true, status: 201, json: async () => ({ sha: "b1" }) };
				if (method === "POST" && String(url).includes("/git/trees"))
					return { ok: true, status: 201, json: async () => ({ sha: "t2" }) };
				if (method === "POST" && String(url).includes("/git/commits"))
					return { ok: true, status: 201, json: async () => ({ sha: "c1" }) };
				if (method === "PATCH" && String(url).includes("/git/refs/"))
					return { ok: true, status: 200, json: async () => ({ ref: "refs/heads/main" }) };
				return { ok: false, status: 500, text: async () => "unexpected" };
			});

			try {
				const validPatch = [
					"diff --git a/src/app.ts b/src/app.ts",
					"index abc..def 100644",
					"--- a/src/app.ts",
					"+++ b/src/app.ts",
					"@@ -1 +1 @@",
					"-old",
					"+new",
				].join("\n");

				const mockR2Workspace = {
					get: vi.fn().mockImplementation(async (key: string) => {
						if (key.endsWith("/.task/patch.diff")) return { text: async () => validPatch };
						if (key === "workspace/src/app.ts") return { text: async () => "new content" };
						return null;
					}),
				};

				const env = {
					DB: {} as unknown,
					R2_WORKSPACE: mockR2Workspace as unknown,
					CODE_DEPLOY_KEY: "ghp_test_key",
				} as Parameters<typeof gitPush>[1];

				const result = await gitPush(
					{
						repo: "org/repo",
						branch: "feature/test",
						sessionId: "session-1",
						commitMessage: "feat: add feature",
					},
					env,
				);

				const parsed = JSON.parse(result.content);
				expect(parsed.status).toBe("pushed");
				expect(parsed.repo).toBe("org/repo");
				expect(parsed.branch).toBe("feature/test");
				expect(parsed.commitMessage).toBe("feat: add feature");
			} finally {
				globalThis.fetch = originalFetch;
			}
		});

		it("sanitizes commitMessage containing credential patterns in response (Invariant #1)", async () => {
			const originalFetch = globalThis.fetch;
			globalThis.fetch = vi.fn().mockImplementation(async (url: string, opts?: RequestInit) => {
				const method = opts?.method ?? "GET";
				if (method === "GET" && String(url).includes("/git/ref/"))
					return { ok: true, status: 200, json: async () => ({ object: { sha: "h1" } }) };
				if (method === "GET" && String(url).includes("/git/commits/"))
					return { ok: true, status: 200, json: async () => ({ tree: { sha: "t1" } }) };
				if (method === "POST" && String(url).includes("/git/blobs"))
					return { ok: true, status: 201, json: async () => ({ sha: "b1" }) };
				if (method === "POST" && String(url).includes("/git/trees"))
					return { ok: true, status: 201, json: async () => ({ sha: "t2" }) };
				if (method === "POST" && String(url).includes("/git/commits"))
					return { ok: true, status: 201, json: async () => ({ sha: "c1" }) };
				if (method === "PATCH" && String(url).includes("/git/refs/"))
					return { ok: true, status: 200, json: async () => ({ ref: "refs/heads/main" }) };
				return { ok: false, status: 500, text: async () => "unexpected" };
			});

			try {
				const validPatch = [
					"diff --git a/src/app.ts b/src/app.ts",
					"index abc..def 100644",
					"--- a/src/app.ts",
					"+++ b/src/app.ts",
					"@@ -1 +1 @@",
					"-old",
					"+new",
				].join("\n");

				const mockR2Workspace = {
					get: vi.fn().mockImplementation(async (key: string) => {
						if (key.endsWith("/.task/patch.diff")) return { text: async () => validPatch };
						if (key === "workspace/src/app.ts") return { text: async () => "safe content" };
						return null;
					}),
				};

				const env = {
					DB: {} as unknown,
					R2_WORKSPACE: mockR2Workspace as unknown,
					CODE_DEPLOY_KEY: "ghp_test_key",
				} as Parameters<typeof gitPush>[1];

				const result = await gitPush(
					{
						repo: "org/repo",
						branch: "main",
						sessionId: "session-1",
						commitMessage: "add AKIAIOSFODNN7EXAMPLE to config",
					},
					env,
				);

				const parsed = JSON.parse(result.content);
				// The credential pattern should be redacted in the response
				expect(parsed.commitMessage).not.toContain("AKIAIOSFODNN7EXAMPLE");
			} finally {
				globalThis.fetch = originalFetch;
			}
		});
	});
});

// ---------------------------------------------------------------------------
// executeGitPush (integration with mocked fetch + R2)
// ---------------------------------------------------------------------------

describe("executeGitPush", () => {
	/** Build a mock R2 workspace that returns file content by path. */
	function makeWorkspaceR2(files: Record<string, string>) {
		return {
			get: vi.fn().mockImplementation(async (key: string) => {
				const content = files[key];
				if (content === undefined) return null;
				return { text: async () => content };
			}),
		} as unknown as R2Bucket;
	}

	/** Build a minimal mock Env with CODE_DEPLOY_KEY. */
	function makeEnv(overrides: Partial<Env> = {}): Env {
		return {
			CODE_DEPLOY_KEY: "ghp_test_deploy_key",
			...overrides,
		} as unknown as Env;
	}

	/** Standard unified diff for a single modified file. */
	const singleFilePatch = [
		"diff --git a/src/feature.ts b/src/feature.ts",
		"index abc1234..def5678 100644",
		"--- a/src/feature.ts",
		"+++ b/src/feature.ts",
		"@@ -1,3 +1,5 @@",
		" existing",
		"-old",
		"+new",
		"+added",
	].join("\n");

	/** Mock GitHub API responses for the full push flow. */
	function mockGitHubApiFlow() {
		let callIndex = 0;
		return vi.fn().mockImplementation(async (url: string, opts?: RequestInit) => {
			const method = opts?.method ?? "GET";
			callIndex++;

			// GET ref → HEAD sha
			if (method === "GET" && url.includes("/git/ref/heads/")) {
				return {
					ok: true,
					status: 200,
					json: async () => ({ object: { sha: "head-sha-123" } }),
				};
			}
			// GET commit → tree sha
			if (method === "GET" && url.includes("/git/commits/")) {
				return {
					ok: true,
					status: 200,
					json: async () => ({ tree: { sha: "tree-sha-456" } }),
				};
			}
			// POST blob
			if (method === "POST" && url.includes("/git/blobs")) {
				return {
					ok: true,
					status: 201,
					json: async () => ({ sha: `blob-sha-${callIndex}` }),
				};
			}
			// POST tree
			if (method === "POST" && url.includes("/git/trees")) {
				return {
					ok: true,
					status: 201,
					json: async () => ({ sha: "new-tree-sha-789" }),
				};
			}
			// POST commit
			if (method === "POST" && url.includes("/git/commits")) {
				return {
					ok: true,
					status: 201,
					json: async () => ({ sha: "new-commit-sha-abc" }),
				};
			}
			// PATCH ref
			if (method === "PATCH" && url.includes("/git/refs/")) {
				return {
					ok: true,
					status: 200,
					json: async () => ({ ref: "refs/heads/feature/test" }),
				};
			}

			return { ok: false, status: 500, text: async () => "Unexpected request" };
		});
	}

	it("completes full push flow via GitHub Git Data API", async () => {
		const originalFetch = globalThis.fetch;
		const mockFetch = mockGitHubApiFlow();
		globalThis.fetch = mockFetch;

		try {
			const env = makeEnv();
			const r2 = makeWorkspaceR2({ "workspace/src/feature.ts": "new content" });

			await executeGitPush(
				env,
				"session-1",
				"org/repo",
				"feature/test",
				singleFilePatch,
				r2,
				"feat: add feature",
			);

			// Verify the correct API calls were made
			const calls = mockFetch.mock.calls as [string, RequestInit?][];
			const urls = calls.map((c) => c[0]);

			expect(urls.some((u) => u.includes("/git/ref/heads/feature/test"))).toBe(true);
			expect(urls.some((u) => u.includes("/git/commits/head-sha-123"))).toBe(true);
			expect(urls.some((u) => u.includes("/git/blobs"))).toBe(true);
			expect(urls.some((u) => u.includes("/git/trees"))).toBe(true);
			expect(urls.some((u) => u.includes("/git/commits") && !u.includes("head-sha"))).toBe(true);
			expect(urls.some((u) => u.includes("/git/refs/heads/feature/test"))).toBe(true);

			// Verify commit message is passed through
			const commitCall = calls.find(
				(c) =>
					c[0].includes("/git/commits") && !c[0].includes("head-sha") && c[1]?.method === "POST",
			);
			const commitBody = JSON.parse(commitCall?.[1]?.body as string);
			expect(commitBody.message).toBe("feat: add feature");
			expect(commitBody.author.name).toBe("OpenClaw");

			// Verify tree creation includes base_tree (prevents replacing entire repo)
			const treeCall = calls.find((c) => c[0].includes("/git/trees") && c[1]?.method === "POST");
			const treeBody = JSON.parse(treeCall?.[1]?.body as string);
			expect(treeBody.base_tree).toBe("tree-sha-456");

			// Verify non-force ref update
			const refCall = calls.find((c) => c[1]?.method === "PATCH");
			const refBody = JSON.parse(refCall?.[1]?.body as string);
			expect(refBody.force).toBe(false);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("throws on invalid repo format (defense-in-depth)", async () => {
		const env = makeEnv();
		const r2 = makeWorkspaceR2({});

		await expect(executeGitPush(env, "s1", "noslash", "main", singleFilePatch, r2)).rejects.toThrow(
			"Invalid repo format",
		);
	});

	it("throws on invalid branch format (defense-in-depth)", async () => {
		const env = makeEnv();
		const r2 = makeWorkspaceR2({});

		await expect(
			executeGitPush(env, "s1", "org/repo", "bad branch!", singleFilePatch, r2),
		).rejects.toThrow("Invalid branch format");
	});

	it("throws when CODE_DEPLOY_KEY is not set", async () => {
		const env = makeEnv({ CODE_DEPLOY_KEY: undefined as unknown as string });
		const r2 = makeWorkspaceR2({});

		await expect(
			executeGitPush(env, "s1", "org/repo", "main", singleFilePatch, r2),
		).rejects.toThrow("CODE_DEPLOY_KEY not configured");
	});

	it("throws on empty patch", async () => {
		const env = makeEnv();
		const r2 = makeWorkspaceR2({});

		await expect(executeGitPush(env, "s1", "org/repo", "main", "   ", r2)).rejects.toThrow(
			"Empty patch",
		);
	});

	it("throws when patch has no recognizable file changes", async () => {
		const env = makeEnv();
		const r2 = makeWorkspaceR2({});

		await expect(
			executeGitPush(env, "s1", "org/repo", "main", "some random text", r2),
		).rejects.toThrow("No file changes found");
	});

	it("throws when R2 file content contains credential patterns (Invariant #1)", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = mockGitHubApiFlow();

		try {
			const env = makeEnv();
			// File content in R2 contains an AWS key
			const r2 = makeWorkspaceR2({
				"workspace/src/feature.ts": "const key = 'AKIAIOSFODNN7EXAMPLE';",
			});

			await expect(
				executeGitPush(env, "s1", "org/repo", "main", singleFilePatch, r2),
			).rejects.toThrow("credential patterns");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("throws when file not found in R2 workspace", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = mockGitHubApiFlow();

		try {
			const env = makeEnv();
			const r2 = makeWorkspaceR2({}); // No files in R2

			await expect(
				executeGitPush(env, "s1", "org/repo", "main", singleFilePatch, r2),
			).rejects.toThrow("File not found in workspace: src/feature.ts");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("uses default commit message when none provided", async () => {
		const originalFetch = globalThis.fetch;
		const mockFetch = mockGitHubApiFlow();
		globalThis.fetch = mockFetch;

		try {
			const env = makeEnv();
			const r2 = makeWorkspaceR2({ "workspace/src/feature.ts": "content" });

			await executeGitPush(env, "sess-42", "org/repo", "main", singleFilePatch, r2);

			const calls = mockFetch.mock.calls as [string, RequestInit?][];
			const commitCall = calls.find(
				(c) =>
					c[0].includes("/git/commits") && !c[0].includes("head-sha") && c[1]?.method === "POST",
			);
			const commitBody = JSON.parse(commitCall?.[1]?.body as string);
			expect(commitBody.message).toContain("sess-42");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("handles file deletions in the tree", async () => {
		const originalFetch = globalThis.fetch;
		const mockFetch = mockGitHubApiFlow();
		globalThis.fetch = mockFetch;

		const deletePatch = [
			"diff --git a/src/old.ts b/src/old.ts",
			"deleted file mode 100644",
			"index abc..000",
			"--- a/src/old.ts",
			"+++ /dev/null",
			"@@ -1 +0,0 @@",
			"-old code",
		].join("\n");

		try {
			const env = makeEnv();
			const r2 = makeWorkspaceR2({}); // Deleted file doesn't need R2 content

			await executeGitPush(env, "s1", "org/repo", "main", deletePatch, r2, "chore: cleanup");

			// Verify tree creation includes null sha for deletion
			const calls = mockFetch.mock.calls as [string, RequestInit?][];
			const treeCall = calls.find((c) => c[0].includes("/git/trees") && c[1]?.method === "POST");
			const treeBody = JSON.parse(treeCall?.[1]?.body as string);
			expect(treeBody.tree).toEqual([
				{ path: "src/old.ts", mode: "100644", type: "blob", sha: null },
			]);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("propagates GitHub API 401 error without leaking token", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			status: 401,
			text: async () => "Bad credentials",
		});

		try {
			const env = makeEnv();
			const r2 = makeWorkspaceR2({ "workspace/src/feature.ts": "content" });

			await expect(
				executeGitPush(env, "s1", "org/repo", "main", singleFilePatch, r2),
			).rejects.toThrow("check CODE_DEPLOY_KEY");

			// Error should NOT contain the actual token
			try {
				await executeGitPush(env, "s1", "org/repo", "main", singleFilePatch, r2);
			} catch (e) {
				expect((e as Error).message).not.toContain("ghp_test_deploy_key");
			}
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("propagates GitHub API 404 error for missing branch", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			status: 404,
			text: async () => "Not Found",
		});

		try {
			const env = makeEnv();
			const r2 = makeWorkspaceR2({ "workspace/src/feature.ts": "content" });

			await expect(
				executeGitPush(env, "s1", "org/repo", "nonexistent", singleFilePatch, r2),
			).rejects.toThrow("GitHub resource not found");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("throws specific error when all paths are rejected by validation", async () => {
		const env = makeEnv();
		const r2 = makeWorkspaceR2({});
		const traversalPatch = [
			"diff --git a/../../etc/passwd b/../../etc/passwd",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/../../etc/passwd",
			"@@ -0,0 +1 @@",
			"+malicious",
		].join("\n");

		await expect(executeGitPush(env, "s1", "org/repo", "main", traversalPatch, r2)).rejects.toThrow(
			"rejected by path validation",
		);
	});

	it("handles multi-file mixed push (add + modify + delete)", async () => {
		const originalFetch = globalThis.fetch;
		const mockFetch = mockGitHubApiFlow();
		globalThis.fetch = mockFetch;

		const mixedPatch = [
			"diff --git a/src/new.ts b/src/new.ts",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/src/new.ts",
			"@@ -0,0 +1 @@",
			"+new file",
			"diff --git a/src/existing.ts b/src/existing.ts",
			"index 111..222 100644",
			"--- a/src/existing.ts",
			"+++ b/src/existing.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
			"diff --git a/src/removed.ts b/src/removed.ts",
			"deleted file mode 100644",
			"--- a/src/removed.ts",
			"+++ /dev/null",
			"@@ -1 +0,0 @@",
			"-gone",
		].join("\n");

		try {
			const env = makeEnv();
			const r2 = makeWorkspaceR2({
				"workspace/src/new.ts": "new file content",
				"workspace/src/existing.ts": "updated content",
			});

			await executeGitPush(env, "s1", "org/repo", "main", mixedPatch, r2, "feat: mixed changes");

			const calls = mockFetch.mock.calls as [string, RequestInit?][];

			// 2 blobs created (add + modify), not 3 (delete doesn't need blob)
			const blobCalls = calls.filter(
				(c) => String(c[0]).includes("/git/blobs") && c[1]?.method === "POST",
			);
			expect(blobCalls).toHaveLength(2);

			// Tree has 3 entries (add + modify with SHA, delete with null)
			const treeCall = calls.find(
				(c) => String(c[0]).includes("/git/trees") && c[1]?.method === "POST",
			);
			const treeBody = JSON.parse(treeCall?.[1]?.body as string);
			expect(treeBody.tree).toHaveLength(3);
			const deletedEntry = treeBody.tree.find((e: { path: string }) => e.path === "src/removed.ts");
			expect(deletedEntry.sha).toBeNull();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
