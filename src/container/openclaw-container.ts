/**
 * OpenClawContainer — spawns a sandboxed OpenClaw container with R2 mounts.
 *
 * General-purpose agent container configurable at spawn time via env vars
 * and R2 skill mounts. Different agents/skills are injected per session,
 * not baked into the image.
 *
 * Security properties (Security Invariant #1 — no credentials in agent-visible output):
 * - Only short-lived, read-only Google token injected
 * - OPENAI_API_KEY set to "placeholder" — real key injected by Worker LLM proxy
 * - No long-lived API keys (ATLASSIAN_API_TOKEN, GRANOLA_API_KEY, etc.)
 * - OPENAI_BASE_URL points to Worker LLM proxy, not directly to OpenAI
 * - MCP_SERVER_URL points to Worker MCP server (the security boundary)
 * - R2 mounts for skills and session state (skills at /root/skills, sessions at /root/.sessions)
 */

// ---------------------------------------------------------------------------
// Local types
// ---------------------------------------------------------------------------

/** Minimal interface for a running container instance. */
export interface ContainerInstance {
	id: string;
	status: string;
	exec: (cmd: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
	destroy: () => Promise<void>;
}

/** Subset of bindings needed by the container spawner. */
export interface OpenClawContainerEnv {
	/** Cloudflare Containers API binding (typed as unknown until SDK types land). */
	CONTAINERS: unknown;

	/** R2 bucket for skill bundles — mounted read-only at /root/skills. */
	R2_SKILLS: R2Bucket;

	/** R2 bucket for session state — mounted read-write at /root/.sessions. */
	R2_SESSIONS: R2Bucket;

	/** Shared secret the container uses to authenticate requests to the Worker. */
	SANDBOX_AUTH_TOKEN: string;

	/**
	 * Long-lived OpenAI API key — stays in the Worker, never forwarded to the container.
	 * Declared here so TypeScript knows the env shape; never passed into container.env.
	 */
	OPENAI_API_KEY: string;

	/** AI Gateway base URL — used to build the Worker-side proxy URL. */
	AI_GATEWAY_URL: string;

	/** Telegram bot token — long-lived secret, Worker-only, never in container. */
	TELEGRAM_BOT_TOKEN: string;

	/** Telegram chat ID for notifications. */
	TELEGRAM_CHAT_ID: string;

	/** Deployment environment: "production" | "development". */
	ENVIRONMENT: string;
}

/** Parameters for spawning a single container session. */
export interface ContainerSpawnParams {
	/** Unique session identifier passed to the container for tracking. */
	sessionId: string;

	/** Short-lived (1 h) Google read-only OAuth access token. */
	googleReadOnlyToken: string;

	/** Optional R2 path to a specific skill to load. */
	skillPath?: string;
}

// Internal shape of the Containers binding — not yet exported by the CF SDK.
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

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Spawns an OpenClaw Container configured for secure execution.
 * All inter-process communication routes through the Worker; the
 * container never receives long-lived credentials.
 *
 * The container is general-purpose — different skills/agents are
 * injected via env vars and R2 mounts at spawn time.
 */
export async function createOpenClawContainer(
	env: OpenClawContainerEnv,
	params: ContainerSpawnParams,
): Promise<ContainerInstance> {
	const workerBaseUrl =
		(env as unknown as { WORKER_URL?: string }).WORKER_URL || "http://localhost:8787";

	if (!env.CONTAINERS) {
		throw new Error("CONTAINERS binding not configured — check wrangler.toml");
	}

	const binding = env.CONTAINERS as unknown as ContainersBinding;

	try {
		const container = await binding.create({
			image: "moltworker-openclaw:latest",
			enableInternet: false, // Security: container is offline by default. All egress through Worker proxy.
			defaultSleepAfter: "10m",
			env: {
				// LLM routing: OpenClaw -> Worker LLM proxy -> AI Gateway -> model
				OPENAI_BASE_URL: `${workerBaseUrl}/api/sandbox/llm`,

				// MCP: OpenClaw -> Worker MCP server (security boundary for tool calls)
				MCP_SERVER_URL: `${workerBaseUrl}/api/mcp`,

				// Auth: container authenticates to Worker on every request
				SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,

				// Placeholder — OpenClaw custom provider requires OPENAI_API_KEY to be set,
				// but the real key is injected by the Worker LLM proxy. This value never
				// reaches OpenAI directly (container has no internet).
				OPENAI_API_KEY: "placeholder",

				// Short-lived read-only Google token (expires in ~1 h)
				GOOGLE_WORKSPACE_CLI_TOKEN: params.googleReadOnlyToken,

				// Session tracking for audit logs and loop-guard
				SESSION_ID: params.sessionId,
			},
			mounts: [
				{ bucket: env.R2_SKILLS, path: "/root/skills" },
				{ bucket: env.R2_SESSIONS, path: "/root/.sessions" },
			],
		});
		return container;
	} catch (err) {
		const message = err instanceof Error ? err.message : "Unknown container error";
		console.error(`Container spawn failed: ${message}`);
		throw new Error(`Failed to spawn OpenClaw container: ${message}`);
	}
}
