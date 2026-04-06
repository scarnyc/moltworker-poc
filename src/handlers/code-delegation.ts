/**
 * Code Delegation Handler — orchestrates the full code task flow.
 *
 * Flow:
 * 1. Audit log the request
 * 2. HITL #1: user approves the coding task
 * 3. Spawn Code Container with the task
 * 4. Poll R2_WORKSPACE for completion (status file)
 * 5. Read result + diff summary
 * 6. If changes exist → HITL #2: user approves git push
 * 7. Execute git push from Worker using CODE_DEPLOY_KEY (never in container)
 * 8. Audit log the outcome
 *
 * Invariants enforced:
 * - #1: filterCredentials applied to result text before returning
 * - #2: every action audit-logged
 * - #8: CODE_DEPLOY_KEY never forwarded to container
 */

import { type CodeContainerEnv, spawnCodeContainer } from "../containers/code-container";
import {
	type ConfirmationRequest,
	type ConfirmationResult,
	requestConfirmation,
} from "../security/confirmation-gate";
import { containsCredential, filterCredentials } from "../security/credential-filter";
import { validateEgressUrl } from "../security/network-policy";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

/** Injected confirmation function — override in tests. */
export type ConfirmFn = (
	env: Record<string, unknown>,
	request: ConfirmationRequest,
) => Promise<ConfirmationResult>;

/** Injected container spawner — override in tests. */
export type SpawnFn = typeof spawnCodeContainer;

export interface CodeDelegationRequest {
	task: string;
	repo: string;
	branch?: string;
}

export interface DiffSummary {
	hasChanges: boolean;
	fileCount: number;
	files: string[];
	insertions: number;
	deletions: number;
}

export interface CodeDelegationResult {
	status: "denied" | "running" | "completed" | "push_denied" | "timeout";
	pushed: boolean;
	sessionId?: string;
	diff?: string;
}

/** Maximum time to wait for container completion (10 minutes). */
const MAX_WAIT_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 5_000;

export async function handleCodeDelegation(
	env: Env,
	request: CodeDelegationRequest,
	_confirmFn: ConfirmFn = requestConfirmation,
	_spawnFn: SpawnFn = spawnCodeContainer,
): Promise<CodeDelegationResult> {
	const requestId = crypto.randomUUID();
	const audit = new AuditLogger(env.DB);

	try {
		await audit.log({
			request_id: requestId,
			action: "code_delegation_requested",
			actor: "agent",
			details: JSON.stringify({
				task: request.task.slice(0, 200),
				repo: request.repo,
			}),
		});

		// HITL #1: Approve the coding task
		const confirmation1 = await _confirmFn(env as unknown as Record<string, unknown>, {
			toolName: "delegate_code_task",
			args: {
				repo: request.repo,
				task: request.task.slice(0, 500),
			},
			requestId,
			sessionId: requestId,
		});

		if (confirmation1.status === "denied") {
			await audit.log({
				request_id: requestId,
				action: "code_delegation_denied",
				actor: "user",
				details: "{}",
			});
			return { status: "denied", pushed: false };
		}

		// For pending confirmations we return early — caller will retry
		if (confirmation1.status === "pending") {
			return {
				status: "running",
				pushed: false,
				sessionId: confirmation1.confirmationId,
			};
		}

		// Spawn Code Container
		const containerEnv: CodeContainerEnv = {
			CODE_CONTAINERS: env.CODE_CONTAINERS,
			R2_WORKSPACE: (env as unknown as { R2_WORKSPACE: R2Bucket }).R2_WORKSPACE,
			SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
			ENVIRONMENT: env.ENVIRONMENT,
			WORKER_URL: env.WORKER_URL,
			CF_ACCOUNT_ID: env.CF_ACCOUNT_ID,
			R2_ACCESS_KEY_ID: (env as Record<string, unknown>).R2_ACCESS_KEY_ID as string | undefined,
			R2_SECRET_ACCESS_KEY: (env as Record<string, unknown>).R2_SECRET_ACCESS_KEY as
				| string
				| undefined,
		};
		const { sessionId } = await _spawnFn(containerEnv, request.task, request.repo);

		await audit.log({
			request_id: requestId,
			action: "code_delegation_started",
			actor: "system",
			details: JSON.stringify({ sessionId }),
		});

		// Poll for completion
		const r2Workspace = (env as unknown as { R2_WORKSPACE: R2Bucket }).R2_WORKSPACE;
		const start = Date.now();
		let completed = false;

		while (Date.now() - start < MAX_WAIT_MS) {
			const statusObj = await r2Workspace.get(`${sessionId}/.task/status`);
			if (statusObj) {
				const statusText = await statusObj.text();
				if (statusText.trim() === "done") {
					completed = true;
					break;
				}
			}
			await sleep(POLL_INTERVAL_MS);
		}

		if (!completed) {
			await audit.log({
				request_id: requestId,
				action: "code_delegation_timeout",
				actor: "system",
				details: JSON.stringify({ sessionId }),
			});
			return { status: "timeout", pushed: false, sessionId };
		}

		// Read result and apply credential filter (Invariant #1)
		const resultObj = await r2Workspace.get(`${sessionId}/.task/result.md`);
		if (resultObj) {
			// Filter credentials from result before any logging/display
			const filteredResult = filterCredentials(await resultObj.text());
			await audit.log({
				request_id: requestId,
				action: "code_delegation_result",
				actor: "system",
				details: JSON.stringify({ sessionId, resultPreview: filteredResult.slice(0, 200) }),
			});
		}

		// Compute diff summary
		const diff = await computeDiffSummary(r2Workspace, sessionId);

		if (!diff.hasChanges) {
			await audit.log({
				request_id: requestId,
				action: "code_delegation_completed",
				actor: "system",
				details: JSON.stringify({ sessionId, pushed: false, reason: "no_changes" }),
			});
			return { status: "completed", pushed: false, sessionId };
		}

		// HITL #2: Approve git push
		const pushMessage = buildPushMessage(request.repo, diff);

		const confirmation2 = await _confirmFn(env as unknown as Record<string, unknown>, {
			toolName: "code_push",
			args: {
				repo: request.repo,
				fileCount: diff.fileCount,
				files: diff.files.join(", "),
				insertions: diff.insertions,
				deletions: diff.deletions,
			},
			requestId: `${requestId}-push`,
			sessionId,
		});

		if (confirmation2.status === "denied") {
			await audit.log({
				request_id: requestId,
				action: "code_push_denied",
				actor: "user",
				details: JSON.stringify({ sessionId }),
			});
			return {
				status: "push_denied",
				pushed: false,
				sessionId,
				diff: pushMessage,
			};
		}

		if (confirmation2.status === "pending") {
			return {
				status: "running",
				pushed: false,
				sessionId,
				diff: pushMessage,
			};
		}

		// Read patch text for executeGitPush (single read — no TOCTOU window)
		const patchObj = await r2Workspace.get(`${sessionId}/.task/patch.diff`);
		if (!patchObj) {
			throw new Error(`Patch file not found for session ${sessionId}`);
		}
		const patchText = await patchObj.text();

		// Execute git push from Worker with CODE_DEPLOY_KEY (never in container)
		await executeGitPush(
			env,
			sessionId,
			request.repo,
			request.branch ?? "main",
			patchText,
			r2Workspace,
		);

		await audit.log({
			request_id: requestId,
			action: "code_push_completed",
			actor: "system",
			details: JSON.stringify({ sessionId, repo: request.repo }),
		});

		return {
			status: "completed",
			pushed: true,
			sessionId,
			diff: pushMessage,
		};
	} catch (error) {
		const msg = error instanceof Error ? error.message : "Unknown error";
		console.error(`[code-delegation] Error: ${filterCredentials(msg)}`);
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function computeDiffSummary(r2Workspace: R2Bucket, sessionId: string): Promise<DiffSummary> {
	const diffObj = await r2Workspace.get(`${sessionId}/.task/diff.json`);
	if (!diffObj) {
		// Missing diff.json is legitimate (container may not have produced changes)
		console.warn(
			`[code-delegation] No diff.json found for session ${sessionId} — treating as no changes`,
		);
		return { hasChanges: false, fileCount: 0, files: [], insertions: 0, deletions: 0 };
	}
	// Corrupt diff.json is a real error — do NOT silently swallow it.
	// A silent fallback here would discard the user's completed work.
	const text = await diffObj.text();
	try {
		return JSON.parse(text) as DiffSummary;
	} catch (err) {
		throw new Error(
			`Failed to parse diff.json for session ${sessionId}: ${err instanceof Error ? err.message : String(err)}. ` +
				`Content starts with: ${text.slice(0, 100)}`,
		);
	}
}

function buildPushMessage(repo: string, diff: DiffSummary): string {
	const fileLines = diff.files.map((f) => `  - ${f}`);
	return [
		`Claude Code wants to push ${diff.fileCount} files to ${repo}:`,
		"",
		...fileLines,
		"",
		`+${diff.insertions} -${diff.deletions}`,
	].join("\n");
}

// ---------------------------------------------------------------------------
// Patch parsing
// ---------------------------------------------------------------------------

export interface PatchFileEntry {
	path: string;
	type: "add" | "modify" | "delete";
}

/**
 * Validate a file path from a patch — reject traversal, absolute paths, null bytes.
 * Returns true if the path is safe.
 */
function isSafePath(filePath: string): boolean {
	if (!filePath) return false;
	if (filePath.includes("\0")) return false;
	if (filePath.startsWith("/")) return false;
	// Reject any segment that is ".." (path traversal)
	const segments = filePath.split("/");
	return !segments.some((s) => s === "..");
}

/**
 * Parse a unified diff to extract file paths and change types.
 * Skips binary files and rejects unsafe paths (traversal, absolute, null bytes).
 */
export function parsePatchFilePaths(patchText: string): {
	entries: PatchFileEntry[];
	rejectedCount: number;
} {
	const entries: PatchFileEntry[] = [];
	const lines = patchText.split("\n");
	let rejectedCount = 0;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line) continue;

		const diffMatch = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
		if (!diffMatch) continue;

		const filePath = diffMatch[2] as string;

		// Security: reject path traversal, absolute paths, null bytes
		if (!isSafePath(filePath)) {
			console.warn(`[git-push] Skipping unsafe path in patch: ${filePath.slice(0, 100)}`);
			rejectedCount++;
			continue;
		}

		// Look ahead for mode/binary indicators (max 5 lines)
		let fileType: "add" | "modify" | "delete" = "modify";
		let isBinary = false;

		for (let j = i + 1; j < lines.length && j < i + 6; j++) {
			const lookahead = lines[j] ?? "";
			if (lookahead.startsWith("diff --git")) break;
			if (lookahead.startsWith("new file mode")) {
				fileType = "add";
			} else if (lookahead.startsWith("deleted file mode")) {
				fileType = "delete";
			} else if (lookahead.startsWith("Binary files")) {
				isBinary = true;
			}
		}

		if (!isBinary) {
			entries.push({ path: filePath, type: fileType });
		}
	}

	return { entries, rejectedCount };
}

// ---------------------------------------------------------------------------
// GitHub Git Data API
// ---------------------------------------------------------------------------

const GITHUB_API_BASE = "https://api.github.com";

/**
 * GitHub API fetch wrapper with Bearer auth and SSRF validation (Invariant #8).
 * Never includes the token in error messages (Invariant #1).
 */
export async function githubApi<T>(
	method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
	apiPath: string,
	token: string,
	body?: unknown,
): Promise<T> {
	const url = `${GITHUB_API_BASE}${apiPath}`;
	validateEgressUrl(url);

	let res: Response;
	try {
		res = await fetch(url, {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/vnd.github.v3+json",
				"Content-Type": "application/json",
				"User-Agent": "moltworker-poc",
			},
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});
	} catch (err) {
		// Network-level failure (DNS, timeout, connection refused)
		throw new Error(
			`GitHub API network error for ${method} ${apiPath}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	if (!res.ok) {
		const errorBody = await res
			.text()
			.catch(() => "")
			.then((t) => t.slice(0, 4096));
		// Invariant #1: Never include token in error messages
		if (res.status === 401) {
			throw new Error("GitHub API authentication failed — check CODE_DEPLOY_KEY");
		}
		if (res.status === 403) {
			const isRateLimit = errorBody.includes("rate limit") || errorBody.includes("API rate limit");
			throw new Error(
				isRateLimit
					? `GitHub API rate limit exceeded — wait and retry: ${apiPath}`
					: `GitHub API permission denied: ${apiPath} — ${errorBody.slice(0, 200)}`,
			);
		}
		if (res.status === 404) {
			throw new Error(`GitHub resource not found: ${apiPath}`);
		}
		if (res.status === 422) {
			const hint = errorBody.includes("Update is not a fast forward")
				? " — branch has diverged, pull latest first"
				: "";
			throw new Error(`GitHub API rejected the update: ${apiPath}${hint}`);
		}
		throw new Error(`GitHub API error ${res.status}: ${apiPath} — ${errorBody.slice(0, 200)}`);
	}

	// Parse JSON with context on failure (GitHub CDN can return HTML with 200)
	try {
		return (await res.json()) as T;
	} catch (err) {
		throw new Error(
			`GitHub API returned non-JSON response for ${method} ${apiPath} (status ${res.status})`,
		);
	}
}

// ---------------------------------------------------------------------------
// executeGitPush — Worker-side push via GitHub Git Data API
// ---------------------------------------------------------------------------

/**
 * Push file changes to GitHub using the Git Data API.
 *
 * Flow: parse patch → read files from R2 → create blobs → create tree → create commit → update ref.
 *
 * CODE_DEPLOY_KEY never enters the container (Invariant #8).
 * patchText is pre-validated by the caller (credential scan, size cap).
 * validateEgressUrl() called before every GitHub API fetch (Invariant #8).
 */
/** Regex for repo/branch values safe to interpolate into URL path segments. */
const SAFE_PATH_SEGMENT = /^[a-zA-Z0-9_.\/-]+$/;

export async function executeGitPush(
	env: Pick<Env, "CODE_DEPLOY_KEY">,
	sessionId: string,
	repo: string,
	branch: string,
	patchText: string,
	r2Workspace: R2Bucket,
	commitMessage?: string,
): Promise<void> {
	const token = env.CODE_DEPLOY_KEY;
	if (!token) {
		throw new Error("CODE_DEPLOY_KEY not configured — cannot push to GitHub");
	}

	// Defense-in-depth: validate repo/branch even though callers have Zod schemas
	if (!repo.includes("/") || !SAFE_PATH_SEGMENT.test(repo)) {
		throw new Error("Invalid repo format — expected owner/name");
	}
	if (!SAFE_PATH_SEGMENT.test(branch)) {
		throw new Error("Invalid branch format");
	}

	if (!patchText.trim()) {
		throw new Error("Empty patch — nothing to push");
	}

	// 1. Parse patch to extract changed files
	const { entries: files, rejectedCount } = parsePatchFilePaths(patchText);
	if (files.length === 0) {
		if (rejectedCount > 0) {
			throw new Error(
				`Patch contained ${rejectedCount} file(s) but all were rejected by path validation (traversal, absolute path, or null bytes)`,
			);
		}
		throw new Error("No file changes found in patch");
	}

	// 2. Get current branch HEAD
	const ref = await githubApi<{ object: { sha: string } }>(
		"GET",
		`/repos/${repo}/git/ref/heads/${branch}`,
		token,
	);
	const headSha = ref.object.sha;

	// 3. Get current commit to find base tree
	const headCommit = await githubApi<{ tree: { sha: string } }>(
		"GET",
		`/repos/${repo}/git/commits/${headSha}`,
		token,
	);
	const baseTreeSha = headCommit.tree.sha;

	// 4. Create blobs for each added/modified file; mark deletions
	const treeEntries: Array<{
		path: string;
		mode: string;
		type: string;
		sha: string | null;
	}> = [];

	for (const file of files) {
		if (file.type === "delete") {
			treeEntries.push({ path: file.path, mode: "100644", type: "blob", sha: null });
			continue;
		}

		// Read file content from R2 workspace (FUSE-backed)
		const r2Key = `workspace/${file.path}`;
		const fileObj = await r2Workspace.get(r2Key);
		if (!fileObj) {
			throw new Error(`File not found in workspace: ${file.path}`);
		}

		let content: string;
		try {
			content = await fileObj.text();
		} catch (err) {
			throw new Error(
				`Failed to read file from R2: ${file.path} — ${err instanceof Error ? err.message : String(err)}`,
			);
		}

		// Invariant #1: scan actual file content for credentials before uploading to GitHub
		if (containsCredential(content)) {
			throw new Error(
				`File ${file.path} contains credential patterns — refusing to push. Remove credentials and retry.`,
			);
		}

		const blob = await githubApi<{ sha: string }>("POST", `/repos/${repo}/git/blobs`, token, {
			content,
			encoding: "utf-8",
		});

		treeEntries.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
	}

	// 5. Create new tree (base_tree preserves unchanged files)
	const newTree = await githubApi<{ sha: string }>("POST", `/repos/${repo}/git/trees`, token, {
		base_tree: baseTreeSha,
		tree: treeEntries,
	});

	// 6. Create commit
	const message = commitMessage ?? `chore: code changes from session ${sessionId}`;
	const newCommit = await githubApi<{ sha: string }>("POST", `/repos/${repo}/git/commits`, token, {
		message,
		tree: newTree.sha,
		parents: [headSha],
		author: {
			name: "OpenClaw",
			email: "openclaw@container.local",
			date: new Date().toISOString(),
		},
	});

	// 7. Update branch ref (non-force — prevents overwriting others' work)
	try {
		await githubApi<{ ref: string }>("PATCH", `/repos/${repo}/git/refs/heads/${branch}`, token, {
			sha: newCommit.sha,
			force: false,
		});
	} catch (err) {
		// Commit was created but ref update failed — log for recovery
		console.error(
			`[git-push] CRITICAL: Commit ${newCommit.sha} created on ${repo} but branch ref update ` +
				`for ${branch} failed. Manual recovery: git update-ref refs/heads/${branch} ${newCommit.sha}`,
		);
		throw err;
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
