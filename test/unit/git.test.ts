import { describe, expect, it, vi } from "vitest";
import { GitPushSchema, gitPush, gitPushTool } from "../../src/tools/git";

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
		it("throws 'not yet implemented' from executeGitPush (expected)", async () => {
			// Build a minimal mock env with an R2 bucket that returns a patch
			const mockPatchText = "diff --git a/file.ts b/file.ts\n+added line\n";
			const mockR2Workspace = {
				get: vi.fn().mockResolvedValue({
					text: vi.fn().mockResolvedValue(mockPatchText),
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
			).rejects.toThrow("not yet implemented");
		});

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
	});
});
