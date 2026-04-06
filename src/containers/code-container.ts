/**
 * CodeContainer — spawns a sandboxed Claude Code container for coding tasks.
 *
 * Security properties:
 * - enableInternet: true (npm, pip, git require internet access)
 * - NO service credentials injected (Atlassian, Granola, Google, Telegram, etc.)
 * - ANTHROPIC_API_KEY = SANDBOX_AUTH_TOKEN (authenticates to Worker LLM proxy, not real Anthropic key)
 * - ANTHROPIC_BASE_URL points to Worker LLM proxy, not directly to Anthropic
 * - R2 credentials scoped to storage only (S3 API for task I/O, no FUSE mount)
 * - Git push is executed by the Worker (with CODE_DEPLOY_KEY), never the container
 *
 * Invariant #1: No credentials in agent-visible output
 * Invariant #8: SSRF blocked — no service creds means no useful targets
 */

import { validateEgressUrl } from "../security/network-policy";

// ---------------------------------------------------------------------------
// Config shape (exported for tests)
// ---------------------------------------------------------------------------

export interface CodeContainerConfig {
	enableInternet: boolean;
	defaultSleepAfter: string;
	envVars: {
		ANTHROPIC_API_KEY: string;
		ANTHROPIC_BASE_URL: string;
		SANDBOX_AUTH_TOKEN: string;
		WORKER_URL: string;
		SESSION_ID?: string;
	};
}

/** Minimal Env subset needed by the Code Container spawner. */
export interface CodeContainerEnv {
	/** Cloudflare Containers DO binding for CodeContainer. */
	CODE_CONTAINERS: DurableObjectNamespace;

	/** R2 bucket for workspace (task input/output). */
	R2_WORKSPACE: R2Bucket;

	/** Shared secret for container-to-Worker auth. */
	SANDBOX_AUTH_TOKEN: string;

	/** Deployment environment. */
	ENVIRONMENT: string;

	/** Worker's public URL — used as LLM proxy base. */
	WORKER_URL: string;

	/** Cloudflare account ID for R2 S3 API access. */
	CF_ACCOUNT_ID?: string;

	/** R2 S3 API credentials for direct R2 reads/writes (no FUSE). */
	R2_ACCESS_KEY_ID?: string;
	R2_SECRET_ACCESS_KEY?: string;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Returns the base container configuration.
 * Exported for unit testing — does not require a live Env.
 */
export function getCodeContainerConfig(
	workerBaseUrl: string,
	sandboxToken: string,
): CodeContainerConfig {
	return {
		enableInternet: true, // npm, pip, git need internet
		defaultSleepAfter: "30m",
		envVars: {
			// Claude Code uses Anthropic API format. The Worker LLM proxy has an
			// Anthropic passthrough path that accepts /v1/messages requests, injects
			// the real ANTHROPIC_API_KEY, and forwards to AI Gateway.
			ANTHROPIC_API_KEY: sandboxToken,
			ANTHROPIC_BASE_URL: `${workerBaseUrl}/api/sandbox/llm`,
			SANDBOX_AUTH_TOKEN: sandboxToken,
			WORKER_URL: workerBaseUrl,
			// NO service credentials — git push goes through Worker with HITL
		},
	};
}

/**
 * Spawns a Code Container for a given coding task via the DO binding.
 *
 * 1. Writes prompt.md and repo.json to R2_WORKSPACE under the session prefix.
 * 2. Gets a DO stub and starts the container (enableInternet=true, no service creds).
 * 3. Returns containerId and sessionId for polling.
 */
export async function spawnCodeContainer(
	env: CodeContainerEnv,
	task: string,
	repo: string,
): Promise<{ containerId: string; sessionId: string }> {
	if (!env.CODE_CONTAINERS) {
		throw new Error("CODE_CONTAINERS binding not configured — check wrangler.toml");
	}

	const workerBaseUrl = env.WORKER_URL || "http://localhost:8787";

	const sandboxToken = env.SANDBOX_AUTH_TOKEN;
	const sessionId = `code-${crypto.randomUUID().slice(0, 8)}`;
	const config = getCodeContainerConfig(workerBaseUrl, sandboxToken);

	// Write task prompt to R2 workspace (container reads this via S3 API on startup)
	await env.R2_WORKSPACE.put(`${sessionId}/.task/prompt.md`, task);

	// Write repo metadata for container reference
	// Defense-in-depth: validate the clone URL even though repo is Zod-regex-validated (Invariant #8)
	const cloneUrl = `https://github.com/${repo}.git`;
	validateEgressUrl(cloneUrl);

	await env.R2_WORKSPACE.put(`${sessionId}/.task/repo.json`, JSON.stringify({ repo, cloneUrl }));

	try {
		// Get a new unique DO stub for this code container session
		const id = env.CODE_CONTAINERS.newUniqueId();
		const stub = env.CODE_CONTAINERS.get(id) as unknown as {
			start: (opts: {
				envVars: Record<string, string>;
				enableInternet: boolean;
			}) => Promise<void>;
		};

		// CRITICAL: key is "envVars" not "env" — the @cloudflare/containers
		// Container class ignores "env" and falls back to this.envVars (which
		// is empty). Using the wrong key means zero env vars reach the container.
		const envVars: Record<string, string> = {
			...config.envVars,
			SESSION_ID: sessionId,
		};

		// R2 S3 API credentials for direct R2 reads/writes (no FUSE mount)
		if (env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.CF_ACCOUNT_ID) {
			envVars.AWS_ACCESS_KEY_ID = env.R2_ACCESS_KEY_ID;
			envVars.AWS_SECRET_ACCESS_KEY = env.R2_SECRET_ACCESS_KEY;
			envVars.CF_ACCOUNT_ID = env.CF_ACCOUNT_ID;
		}

		await stub.start({
			envVars,
			enableInternet: config.enableInternet,
		});

		return { containerId: id.toString(), sessionId };
	} catch (err) {
		const message = err instanceof Error ? err.message : "Unknown container error";
		console.error(`Code Container spawn failed: ${message}`);
		throw new Error(`Failed to spawn code container: ${message}`);
	}
}
