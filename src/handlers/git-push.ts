/**
 * Git Push Handler — Worker-side push via GitHub Git Data API.
 *
 * Extracted from code-delegation.ts — these functions are shared by the
 * git_push MCP tool and were originally part of the Code Container pipeline.
 *
 * CODE_DEPLOY_KEY never enters any container (Invariant #8).
 * validateEgressUrl() called before every GitHub API fetch (Invariant #8).
 * Credential scan on file content before upload (Invariant #1).
 */

import { containsCredential } from "../security/credential-filter";
import { validateEgressUrl } from "../security/network-policy";
import type { Env } from "../types";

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
