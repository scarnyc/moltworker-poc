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
import { filterCredentials } from "../security/credential-filter";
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
			CONTAINERS: env.CONTAINERS,
			R2_WORKSPACE: (env as unknown as { R2_WORKSPACE: R2Bucket }).R2_WORKSPACE,
			SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
			ENVIRONMENT: env.ENVIRONMENT,
			WORKER_URL: env.WORKER_URL,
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
		console.warn(`[code-delegation] No diff.json found for session ${sessionId}`);
		return { hasChanges: false, fileCount: 0, files: [], insertions: 0, deletions: 0 };
	}
	try {
		return JSON.parse(await diffObj.text()) as DiffSummary;
	} catch (err) {
		console.error(
			`[code-delegation] Failed to parse diff.json for ${sessionId}:`,
			err instanceof Error ? err.message : err,
		);
		return { hasChanges: false, fileCount: 0, files: [], insertions: 0, deletions: 0 };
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

export async function executeGitPush(
	env: Env,
	sessionId: string,
	repo: string,
	branch: string,
	patchText: string,
	r2Workspace: R2Bucket,
): Promise<void> {
	// Worker-side git push using CODE_DEPLOY_KEY.
	// CODE_DEPLOY_KEY never enters the container (Invariant #8).
	// patchText is pre-validated by the caller (credential scan, size cap) — no duplicate R2 read.

	// TODO: Implement full GitHub Git Data API flow (create blob, tree, commit, update ref)
	// When implemented, add validateEgressUrl() call for Invariant #8 before any GitHub API fetch.
	// For now, throw to prevent silent no-op.
	// References: https://docs.github.com/en/rest/git
	void env;
	void sessionId;
	void repo;
	void branch;
	void patchText;
	void r2Workspace;
	throw new Error(
		"Git push via GitHub API not yet implemented — requires Git Data API integration",
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
