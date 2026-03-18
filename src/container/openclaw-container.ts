import type { Env } from "../types";

/**
 * OpenClawContainer spawning — gets a DO stub and starts the container
 * with per-session environment variables.
 *
 * Restored Architecture: OpenClaw runs autonomously inside the container and
 * reaches the Worker via HTTP for LLM calls (AI Gateway proxy) and tool
 * execution (MCP server). The Worker remains the security boundary — all
 * real credentials live there and are injected at tool-execution time.
 *
 * Security properties:
 * - enableInternet: true — container has internet but no real credentials
 * - OPENAI_API_KEY: "placeholder" — never the real key
 * - SANDBOX_AUTH_TOKEN: authenticates to our Worker only, not usable elsewhere
 * - GOOGLE_WORKSPACE_CLI_TOKEN: short-lived read-only access token
 * - All real secrets (Google refresh tokens, Atlassian, Brave, etc.) stay in Worker
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Minimal interface for interacting with a running container DO stub. */
export interface ContainerInstance {
	readonly id: string;
	readonly status: "running" | "stopped" | "error" | (string & {});
	runCommand: (cmd: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
	destroy: () => Promise<void>;
}

/**
 * Subset of Env the container spawner needs — Cloudflare bindings plus the
 * shared secret and Worker URL needed to build proxy URLs.
 * Using Pick<Env,...> ensures these fields stay in sync with the parent type.
 */
export type OpenClawContainerEnv = Pick<
	Env,
	"CONTAINERS" | "R2_SKILLS" | "R2_SESSIONS" | "SANDBOX_AUTH_TOKEN" | "WORKER_URL"
>;

/** Parameters for spawning a single container session. */
export interface ContainerSpawnParams {
	/** Unique session identifier passed to the container for audit tracking. */
	sessionId: string;

	/** Short-lived read-only Google OAuth access token. */
	googleReadOnlyToken: string;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Spawns an OpenClaw container via the Durable Object binding.
 *
 * Gets a unique DO stub, then calls start() with per-session env vars.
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
	if (!env.WORKER_URL || !env.WORKER_URL.startsWith("https://")) {
		throw new Error("WORKER_URL must be a valid HTTPS URL");
	}

	const workerBaseUrl = env.WORKER_URL.replace(/\/$/, "");

	try {
		// Get a new unique DO stub for this container session
		const id = env.CONTAINERS.newUniqueId();
		const stub = env.CONTAINERS.get(id) as unknown as ContainerStub;

		// Start the container with per-session env vars
		await stub.start({
			env: {
				SESSION_ID: params.sessionId,
				OPENCLAW_HOME: "/root/.openclaw",
				OPENAI_BASE_URL: `${workerBaseUrl}/api/sandbox/llm`,
				MCP_SERVER_URL: `${workerBaseUrl}/api/mcp`,
				SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
				OPENAI_API_KEY: "placeholder", // Never the real key — Worker injects real key at AI Gateway
				GOOGLE_WORKSPACE_CLI_TOKEN: params.googleReadOnlyToken,
			},
			enableInternet: true,
		});

		return {
			id: id.toString(),
			status: "running",
			runCommand: async (_cmd: string[]) => {
				// Container command execution not yet supported via DO stub — OpenClaw drives its own loop
				throw new Error("runCommand() not supported via DO stub — OpenClaw drives autonomously");
			},
			destroy: async () => {
				await stub.destroy();
			},
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : "Unknown container error";
		console.error(`Container spawn failed: ${message}`);
		throw new Error(`Failed to spawn OpenClaw container: ${message}`, { cause: err });
	}
}

/** Internal stub interface for the Container DO. */
interface ContainerStub {
	start: (opts: { env: Record<string, string>; enableInternet: boolean }) => Promise<void>;
	destroy: () => Promise<void>;
}
