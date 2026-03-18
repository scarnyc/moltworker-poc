/**
 * CodeContainer — spawns a sandboxed Claude Code container for coding tasks.
 *
 * Security properties:
 * - enableInternet: true (npm, pip, git require internet access)
 * - NO service credentials injected (Atlassian, Granola, Google, Telegram, etc.)
 * - OPENAI_BASE_URL points to Worker LLM proxy, not directly to OpenAI
 * - SANDBOX_AUTH_TOKEN for Worker authentication only
 * - Git push is executed by the Worker (with CODE_DEPLOY_KEY), never the container
 *
 * Invariant #1: No credentials in agent-visible output
 * Invariant #8: SSRF blocked — no service creds means no useful targets
 */

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface ContainersBinding {
	create: (opts: ContainerCreateOptions) => Promise<ContainerInstance>;
}

interface ContainerCreateOptions {
	image: string;
	env: Record<string, string>;
	enableInternet: boolean;
	defaultSleepAfter: string;
	mounts: ContainerMount[];
}

interface ContainerMount {
	bucket: R2Bucket;
	path: string;
}

export interface ContainerInstance {
	id: string;
	status: string;
	exec: (cmd: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
	destroy: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Config shape (exported for tests)
// ---------------------------------------------------------------------------

export interface CodeContainerConfig {
	enableInternet: boolean;
	defaultSleepAfter: string;
	env: {
		OPENAI_BASE_URL: string;
		SANDBOX_AUTH_TOKEN: string;
		SESSION_ID?: string;
	};
}

/** Minimal Env subset needed by the Code Container spawner. */
export interface CodeContainerEnv {
	/** Cloudflare Containers API binding. */
	CONTAINERS: unknown;

	/** R2 bucket for workspace (task input/output). Mounted at /root/workspace. */
	R2_WORKSPACE: R2Bucket;

	/** Shared secret for container-to-Worker auth. */
	SANDBOX_AUTH_TOKEN: string;

	/** Long-lived OpenAI key — stays in Worker, never forwarded to container. */
	OPENAI_API_KEY: string;

	/** Deployment environment. */
	ENVIRONMENT: string;

	/** Worker's public URL — used as LLM proxy base and MCP server base. */
	WORKER_URL: string;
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
		defaultSleepAfter: "10m",
		env: {
			OPENAI_BASE_URL: `${workerBaseUrl}/api/sandbox/llm`,
			SANDBOX_AUTH_TOKEN: sandboxToken,
			// NO service credentials — git push goes through Worker with HITL
		},
	};
}

/**
 * Spawns a Code Container for a given coding task.
 *
 * 1. Writes prompt.md and repo.json to R2_WORKSPACE under the session prefix.
 * 2. Spawns the container (enableInternet=true, no service creds).
 * 3. Returns containerId and sessionId for polling.
 */
export async function spawnCodeContainer(
	env: CodeContainerEnv,
	task: string,
	repo: string,
): Promise<{ containerId: string; sessionId: string }> {
	if (!env.CONTAINERS) {
		throw new Error("CONTAINERS binding not configured — check wrangler.toml");
	}

	const workerBaseUrl = env.WORKER_URL || "http://localhost:8787";

	const sandboxToken = env.SANDBOX_AUTH_TOKEN;
	const sessionId = `code-${crypto.randomUUID().slice(0, 8)}`;
	const config = getCodeContainerConfig(workerBaseUrl, sandboxToken);

	// Write task prompt to R2 workspace (container reads this on startup)
	await env.R2_WORKSPACE.put(`${sessionId}/.task/prompt.md`, task);

	// Write repo metadata for container reference
	await env.R2_WORKSPACE.put(
		`${sessionId}/.task/repo.json`,
		JSON.stringify({ repo, cloneUrl: `https://github.com/${repo}.git` }),
	);

	const binding = env.CONTAINERS as unknown as ContainersBinding;

	try {
		const container = await binding.create({
			image: "moltworker-code:latest",
			...config,
			env: {
				...config.env,
				SESSION_ID: sessionId,
			},
			mounts: [{ bucket: env.R2_WORKSPACE, path: "/root/workspace" }],
		});

		return { containerId: container.id, sessionId };
	} catch (err) {
		const message = err instanceof Error ? err.message : "Unknown container error";
		console.error(`Code Container spawn failed: ${message}`);
		throw new Error(`Failed to spawn code container: ${message}`);
	}
}
