/**
 * git_push MCP tool
 *
 * Pushes local commits to a GitHub repo via the Worker's GitHub API.
 * Requires HITL confirmation. The agent prepares changes locally with
 * container_git (add, commit), then calls this tool.
 *
 * Flow:
 *   1. Read patch from R2 workspace at ${sessionId}/.task/patch.diff
 *   2. Validate patch (no credentials, size cap)
 *   3. Call executeGitPush from code-delegation.ts
 *   4. Return result summary
 *
 * Invariants enforced:
 *   - #1: Patch scanned for credentials before forwarding
 *   - #2: Audit trail via code-delegation handler
 *   - #8: CODE_DEPLOY_KEY never enters the container
 *   - #8: validateEgressUrl called in executeGitPush before GitHub API fetch (Invariant #8)
 */

import { z } from "zod";
import { executeGitPush } from "../handlers/code-delegation";
import { containsCredential, filterCredentials } from "../security/credential-filter";
import type { Env } from "../types";
// Note: This tool delegates fetch() to executeGitPush() in code-delegation.ts.
// validateEgressUrl() is called there (Invariant #8), not here — see code-delegation.ts.

export const GitPushSchema = z.object({
	repo: z
		.string()
		.min(1)
		.regex(/^[a-zA-Z0-9_.\/-]+$/, "Invalid repo format"),
	branch: z
		.string()
		.min(1)
		.regex(/^[a-zA-Z0-9_.\/-]+$/, "Invalid branch format"),
	sessionId: z
		.string()
		.min(1)
		.regex(/^[a-zA-Z0-9_-]+$/),
	commitMessage: z.string().min(1).max(500),
});

/** Maximum patch size: 1MB */
const MAX_PATCH_BYTES = 1_048_576;

export async function gitPush(
	args: z.infer<typeof GitPushSchema>,
	env: Pick<Env, "DB" | "R2_WORKSPACE" | "CODE_DEPLOY_KEY">,
): Promise<{ content: string }> {
	try {
		const input = GitPushSchema.parse(args);

		// 1. Read patch from R2 workspace
		const patchKey = `${input.sessionId}/.task/patch.diff`;
		const patchObj = await env.R2_WORKSPACE.get(patchKey);
		if (!patchObj) {
			throw new Error(`Patch file not found at ${patchKey}`);
		}

		const patchText = await patchObj.text();

		// 2. Validate patch — size cap
		const patchBytes = new TextEncoder().encode(patchText).byteLength;
		if (patchBytes > MAX_PATCH_BYTES) {
			throw new Error(`Patch exceeds size cap: ${patchBytes} bytes > ${MAX_PATCH_BYTES} bytes`);
		}

		// 2b. Validate patch — no credentials (Invariant #1)
		if (containsCredential(patchText)) {
			throw new Error(
				"Patch contains credential patterns — refusing to push. Remove credentials and retry.",
			);
		}

		// 3. Call executeGitPush — pass pre-validated patchText (no duplicate R2 read)
		await executeGitPush(
			env,
			input.sessionId,
			input.repo,
			input.branch,
			patchText,
			env.R2_WORKSPACE,
			input.commitMessage,
		);

		// 4. Return result summary
		return {
			content: JSON.stringify({
				status: "pushed",
				repo: input.repo,
				branch: input.branch,
				sessionId: input.sessionId,
				commitMessage: filterCredentials(input.commitMessage),
			}),
		};
	} catch (error) {
		// Invariant #1: ensure no credential values leak through error messages
		const msg = error instanceof Error ? error.message : String(error);
		throw new Error(filterCredentials(msg));
	}
}

export const gitPushTool = {
	name: "git_push",
	description:
		"Push local commits to a GitHub repo via the Worker's GitHub API. " +
		"Requires HITL confirmation. Prepare changes locally with container_git " +
		"(add, commit), then call this tool.",
	inputSchema: GitPushSchema,
	requiresHitl: true as const,
	credentialKey: "CODE_DEPLOY_KEY",
	handler: gitPush,
};
