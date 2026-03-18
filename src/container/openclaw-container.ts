/**
 * OpenClawContainer — spawns a sandbox container where OpenClaw drives the agent loop.
 *
 * Restored Architecture: OpenClaw runs autonomously inside the container and
 * reaches the Worker via HTTP for LLM calls (AI Gateway proxy) and tool
 * execution (MCP server). The Worker remains the security boundary — all
 * real credentials live there and are injected at tool-execution time.
 *
 * Security properties:
 * - enableInternet: true — container can reach Worker's MCP + LLM proxy only
 * - OPENAI_API_KEY: "placeholder" — never the real key
 * - SANDBOX_AUTH_TOKEN: authenticates to our Worker only, not usable elsewhere
 * - GOOGLE_WORKSPACE_CLI_TOKEN: short-lived (1h) read-only token
 * - All real secrets (Google refresh tokens, Atlassian, Brave, etc.) stay in Worker
 * - R2 mounts for skills (read-only) and sessions (read-write)
 */

// ---------------------------------------------------------------------------
// Local types
// ---------------------------------------------------------------------------

/** Minimal interface for a running container instance. */
export interface ContainerInstance {
	readonly id: string;
	readonly status: "running" | "stopped" | "error" | (string & {});
	exec: (cmd: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
	destroy: () => Promise<void>;
}

/**
 * Bindings the container spawner needs — Cloudflare bindings plus the
 * shared secret and Worker URL needed to build proxy URLs.
 */
export interface OpenClawContainerEnv {
	/** Cloudflare Containers API binding (typed as unknown until SDK types land). */
	CONTAINERS: unknown;

	/** R2 bucket for skill bundles — mounted read-only at /root/skills. */
	R2_SKILLS: R2Bucket;

	/** R2 bucket for session state — mounted read-write at /root/.sessions. */
	R2_SESSIONS: R2Bucket;

	/** Shared secret for Worker ↔ Container authentication. */
	SANDBOX_AUTH_TOKEN: string;

	/** Worker base URL — used to build OPENAI_BASE_URL and MCP_SERVER_URL. */
	WORKER_URL: string;
}

/** Parameters for spawning a single container session. */
export interface ContainerSpawnParams {
	/** Unique session identifier passed to the container for audit tracking. */
	sessionId: string;

	/** Short-lived (1h) read-only Google OAuth access token. */
	googleReadOnlyToken: string;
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
 * Spawns an OpenClaw container that drives its own agent loop.
 *
 * The container reaches the Worker's LLM proxy and MCP server via HTTP.
 * Real credentials never enter the container — OPENAI_API_KEY is "placeholder",
 * SANDBOX_AUTH_TOKEN only authenticates to our Worker, and the Google token
 * is a short-lived read-only access token (not a refresh token).
 */
export async function createOpenClawContainer(
	env: OpenClawContainerEnv,
	params: ContainerSpawnParams,
): Promise<ContainerInstance> {
	if (!env.CONTAINERS) {
		throw new Error("CONTAINERS binding not configured — check wrangler.toml");
	}

	const binding = env.CONTAINERS as unknown as ContainersBinding;
	const workerBaseUrl = env.WORKER_URL.replace(/\/$/, "");

	try {
		const container = await binding.create({
			image: "moltworker-openclaw:latest",
			enableInternet: true, // Container reaches Worker's MCP + LLM proxy via HTTP
			defaultSleepAfter: "10m",
			env: {
				SESSION_ID: params.sessionId,
				OPENCLAW_HOME: "/root/.openclaw",
				OPENAI_BASE_URL: `${workerBaseUrl}/api/sandbox/llm`,
				MCP_SERVER_URL: `${workerBaseUrl}/api/mcp`,
				SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
				OPENAI_API_KEY: "placeholder", // Never the real key — Worker injects real key at AI Gateway
				GOOGLE_WORKSPACE_CLI_TOKEN: params.googleReadOnlyToken,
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
		throw new Error(`Failed to spawn OpenClaw container: ${message}`, { cause: err });
	}
}
