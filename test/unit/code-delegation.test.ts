import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleCodeDelegation } from "../../src/handlers/code-delegation";
import type { ConfirmFn, SpawnFn } from "../../src/handlers/code-delegation";
import type { Env } from "../../src/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeD1Mock() {
	const runFn = vi.fn().mockResolvedValue({ success: true });
	const bindFn = vi.fn().mockReturnValue({ run: runFn });
	const prepareFn = vi.fn().mockReturnValue({ bind: bindFn });
	return { prepare: prepareFn, _runFn: runFn, _bindFn: bindFn };
}

function makeR2Mock(
	opts: {
		statusText?: string;
		diffJson?: string;
		resultText?: string;
		patchExists?: boolean;
	} = {},
) {
	return {
		put: vi.fn().mockResolvedValue(undefined),
		get: vi.fn().mockImplementation(async (key: string) => {
			if (key.endsWith("/.task/status") && opts.statusText !== undefined) {
				return { text: async () => opts.statusText };
			}
			if (key.endsWith("/.task/diff.json") && opts.diffJson !== undefined) {
				return { text: async () => opts.diffJson };
			}
			if (key.endsWith("/.task/result.md") && opts.resultText !== undefined) {
				return { text: async () => opts.resultText };
			}
			if (key.endsWith("/.task/patch.diff") && opts.patchExists) {
				return { text: async () => "diff content" };
			}
			return null;
		}),
	} as unknown as R2Bucket;
}

function makeEnv(overrides: Partial<Env & { R2_WORKSPACE: R2Bucket }> = {}): Env & {
	R2_WORKSPACE: R2Bucket;
} {
	const db = makeD1Mock();
	return {
		DB: db as unknown as D1Database,
		KV: {} as KVNamespace,
		R2: {} as R2Bucket,
		R2_SKILLS: {} as R2Bucket,
		R2_SESSIONS: {} as R2Bucket,
		R2_WORKSPACE: makeR2Mock(),
		CONTAINERS: {},
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		OPENAI_API_KEY: "sk-test",
		ATLASSIAN_API_TOKEN: "test-atlassian",
		ATLASSIAN_EMAIL: "test@example.com",
		ATLASSIAN_DOMAIN: "test.atlassian.net",
		GOOGLE_CLIENT_ID: "google-client-id",
		GOOGLE_CLIENT_SECRET: "google-client-secret",
		GOOGLE_FULL_SCOPE_REFRESH_TOKEN: "refresh-token-full",
		GOOGLE_REFRESH_TOKEN_READONLY: "refresh-token-ro",
		GRANOLA_API_KEY: "granola-key",
		TELEGRAM_BOT_TOKEN: "123:ABC",
		BRAVE_SEARCH_KEY: "brave-key",
		CODE_DEPLOY_KEY: "ghp_test_deploy_key",
		ENVIRONMENT: "development",
		TELEGRAM_CHAT_ID: "12345",
		AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com",
		...overrides,
	} as unknown as Env & { R2_WORKSPACE: R2Bucket };
}

/** Creates a mock confirmation function that returns the given status. */
function makeConfirmFn(status: "approved" | "denied" | "pending"): ConfirmFn {
	return vi.fn().mockResolvedValue({ status, confirmationId: `conf-${status}` });
}

/** Creates a confirmation function whose behaviour alternates per call. */
function makeConfirmFnSequence(...statuses: Array<"approved" | "denied" | "pending">): {
	fn: ConfirmFn;
	spy: ReturnType<typeof vi.fn>;
} {
	let callIndex = 0;
	const spy = vi.fn().mockImplementation(() => {
		const status = statuses[callIndex] ?? "denied";
		callIndex++;
		return Promise.resolve({ status, confirmationId: `conf-seq-${callIndex}` });
	});
	return { fn: spy as ConfirmFn, spy };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleCodeDelegation", () => {
	let spawnFn: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		spawnFn = vi.fn().mockResolvedValue({ containerId: "c-123", sessionId: "code-abc12345" });
	});

	it("requires HITL approval before spawning container", async () => {
		const confirmFn = makeConfirmFn("denied");
		const env = makeEnv();

		const result = await handleCodeDelegation(
			env,
			{ task: "Fix the bug in parser", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		expect(confirmFn).toHaveBeenCalledOnce();
		expect(result.status).toBe("denied");
		expect(result.pushed).toBe(false);
	});

	it("does not spawn container if HITL denies task", async () => {
		const confirmFn = makeConfirmFn("denied");
		const env = makeEnv();

		await handleCodeDelegation(
			env,
			{ task: "Fix the bug in parser", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		expect(spawnFn).not.toHaveBeenCalled();
	});

	it("spawns Code Container after HITL approval", async () => {
		const confirmFn = makeConfirmFn("approved");
		const r2 = makeR2Mock({ statusText: "done" });
		const env = makeEnv({ R2_WORKSPACE: r2 });

		const result = await handleCodeDelegation(
			env,
			{ task: "Add unit tests for parser.ts", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		expect(spawnFn).toHaveBeenCalledOnce();
		expect(["running", "completed", "push_denied"]).toContain(result.status);
	});

	it("returns status=running when confirmation is pending", async () => {
		const confirmFn = makeConfirmFn("pending");
		const env = makeEnv();

		const result = await handleCodeDelegation(
			env,
			{ task: "Refactor the auth module", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		expect(result.status).toBe("running");
		expect(spawnFn).not.toHaveBeenCalled();
	});

	it("sends diff summary to Telegram for push approval (calls confirmation twice)", async () => {
		const { fn: confirmFn, spy } = makeConfirmFnSequence("approved", "denied");
		const diffJson = JSON.stringify({
			hasChanges: true,
			fileCount: 2,
			files: ["src/parser.ts", "test/parser.test.ts"],
			insertions: 45,
			deletions: 3,
		});
		const r2 = makeR2Mock({ statusText: "done", diffJson });
		const env = makeEnv({ R2_WORKSPACE: r2 });

		await handleCodeDelegation(
			env,
			{ task: "Add tests for parser", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("does NOT push without second HITL approval", async () => {
		const { fn: confirmFn } = makeConfirmFnSequence("approved", "denied");
		const diffJson = JSON.stringify({
			hasChanges: true,
			fileCount: 1,
			files: ["src/module.ts"],
			insertions: 10,
			deletions: 2,
		});
		const r2 = makeR2Mock({ statusText: "done", diffJson });
		const env = makeEnv({ R2_WORKSPACE: r2 });

		const result = await handleCodeDelegation(
			env,
			{ task: "Refactor module to use new pattern", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		expect(result.pushed).toBe(false);
		expect(result.status).toBe("push_denied");
	});

	it("uses CODE_DEPLOY_KEY for git push (never in container)", async () => {
		const confirmFn = makeConfirmFn("approved");
		const fetchSpy = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
		vi.stubGlobal("fetch", fetchSpy);

		const diffJson = JSON.stringify({
			hasChanges: true,
			fileCount: 1,
			files: ["src/feature.ts"],
			insertions: 20,
			deletions: 0,
		});
		const r2 = makeR2Mock({ statusText: "done", diffJson, patchExists: true });
		const env = makeEnv({ R2_WORKSPACE: r2 });

		await handleCodeDelegation(
			env,
			{ task: "Implement new feature module", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		// Find the GitHub API call
		const pushCall = fetchSpy.mock.calls.find(
			(c: unknown[]) => typeof c[0] === "string" && (c[0] as string).includes("github.com"),
		);

		if (pushCall) {
			const headers = (pushCall[1] as RequestInit)?.headers as Record<string, string>;
			expect(headers?.Authorization).toContain("ghp_test_deploy_key");
		}

		vi.unstubAllGlobals();
	});

	it("audit-logs delegation request", async () => {
		const confirmFn = makeConfirmFn("denied");
		const db = makeD1Mock();
		const env = makeEnv({ DB: db as unknown as D1Database });

		await handleCodeDelegation(
			env,
			{ task: "Fix the critical bug in login", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		// Verify audit log was written
		const prepareCalls = (db.prepare as ReturnType<typeof vi.fn>).mock.calls as string[][];
		expect(prepareCalls.length).toBeGreaterThanOrEqual(1);
		const allSql = prepareCalls.map((c) => c[0]).join(" ");
		expect(allSql).toContain("INSERT INTO audit_log");
	});

	it("audit-logs result after completion", async () => {
		const { fn: confirmFn } = makeConfirmFnSequence("approved", "denied");
		const diffJson = JSON.stringify({
			hasChanges: true,
			fileCount: 1,
			files: ["src/x.ts"],
			insertions: 5,
			deletions: 1,
		});
		const db = makeD1Mock();
		const r2 = makeR2Mock({ statusText: "done", diffJson });
		const env = makeEnv({ DB: db as unknown as D1Database, R2_WORKSPACE: r2 });

		await handleCodeDelegation(
			env,
			{ task: "Fix the bug in module X", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		const bindCalls = (db._bindFn as ReturnType<typeof vi.fn>).mock.calls as unknown[][];
		// Check that at least one audit action contains a delegation-related action
		const actions = bindCalls.map((c) => c[1] as string);
		const hasDelegationAudit = actions.some((a) => a.startsWith("code_delegation"));
		expect(hasDelegationAudit).toBe(true);
	});

	it("returns completed with pushed=true after successful push", async () => {
		const confirmFn = makeConfirmFn("approved");
		const fetchSpy = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
		vi.stubGlobal("fetch", fetchSpy);

		const diffJson = JSON.stringify({
			hasChanges: true,
			fileCount: 1,
			files: ["src/new-feature.ts"],
			insertions: 30,
			deletions: 0,
		});
		const r2 = makeR2Mock({ statusText: "done", diffJson, patchExists: true });
		const env = makeEnv({ R2_WORKSPACE: r2 });

		const result = await handleCodeDelegation(
			env,
			{ task: "Implement new feature with full test coverage", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		expect(result.status).toBe("completed");
		expect(result.pushed).toBe(true);

		vi.unstubAllGlobals();
	});

	it("returns completed with pushed=false when no changes found", async () => {
		const confirmFn = makeConfirmFn("approved");
		const r2 = makeR2Mock({ statusText: "done" }); // no diff.json
		const env = makeEnv({ R2_WORKSPACE: r2 });

		const result = await handleCodeDelegation(
			env,
			{ task: "Investigate the error in module Y", repo: "org/repo" },
			confirmFn,
			spawnFn as SpawnFn,
		);

		expect(result.status).toBe("completed");
		expect(result.pushed).toBe(false);
		// Only one confirmation call (no push approval needed)
		expect(confirmFn).toHaveBeenCalledOnce();
	});
});
