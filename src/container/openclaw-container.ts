import type { Env } from "../types";

/** KV key for the currently active container DO ID (used by control UI proxy). */
export const ACTIVE_CONTAINER_KV_KEY = "active-container-id";

/** TTL for the active container KV entry — matches MAX_EXTENSIONS × sleepAfter (2h). */
export const CONTAINER_TTL_SECONDS = 2 * 60 * 60;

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
 * - OPENAI_API_KEY: env.SANDBOX_AUTH_TOKEN — authenticates to Worker LLM proxy (never the real OpenAI key)
 * - SANDBOX_AUTH_TOKEN: authenticates to our Worker only, not usable elsewhere
 * - GOOGLE_WORKSPACE_CLI_TOKEN: short-lived read-only access token
 * - OTEL_EXPORTER_OTLP_*: optional, only passed when endpoint is configured (nested guard)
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
	"CONTAINERS" | "R2_SKILLS" | "R2_SESSIONS" | "SANDBOX_AUTH_TOKEN" | "WORKER_URL" | "CF_ACCOUNT_ID"
> & {
	R2_ACCESS_KEY_ID?: string;
	R2_SECRET_ACCESS_KEY?: string;
	OTEL_EXPORTER_OTLP_ENDPOINT?: string;
	OTEL_EXPORTER_OTLP_HEADERS_AUTH?: string;
	BROWSERBASE_API_KEY?: string;
	BROWSERBASE_PROJECT_ID?: string;
};

/** Parameters for spawning a single container session. */
export interface ContainerSpawnParams {
	/** Unique session identifier passed to the container for audit tracking. */
	sessionId: string;

	/** Short-lived read-only Google OAuth access token. */
	googleReadOnlyToken: string;

	/** Git access tier for the container_git local tool. Defaults to "write". */
	gitAccessTier?: "none" | "read" | "write";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Spawns an OpenClaw container via the Durable Object binding.
 *
 * Gets a unique DO stub, then calls start() with per-session env vars.
 * Real credentials never enter the container — OPENAI_API_KEY equals SANDBOX_AUTH_TOKEN,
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
		// CRITICAL: key is "envVars" not "env" — the @cloudflare/containers
		// Container class ignores "env" and falls back to this.envVars (which
		// is empty). Using the wrong key means zero env vars reach the container.
		const envVars: Record<string, string> = {
			SESSION_ID: params.sessionId,
			OPENCLAW_HOME: "/root/.openclaw",
			OPENAI_BASE_URL: `${workerBaseUrl}/api/sandbox/llm`,
			MCP_SERVER_URL: `${workerBaseUrl}/api/mcp`,
			WORKER_URL: workerBaseUrl,
			SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
			OPENAI_API_KEY: env.SANDBOX_AUTH_TOKEN, // Used as Bearer token to authenticate to Worker LLM proxy
			GOOGLE_WORKSPACE_CLI_TOKEN: params.googleReadOnlyToken,
			GIT_ACCESS_TIER: params.gitAccessTier || "write",
		};

		// R2 FUSE mount credentials (S3-compatible, scoped to R2 only)
		if (env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.CF_ACCOUNT_ID) {
			envVars.AWS_ACCESS_KEY_ID = env.R2_ACCESS_KEY_ID;
			envVars.AWS_SECRET_ACCESS_KEY = env.R2_SECRET_ACCESS_KEY;
			envVars.CF_ACCOUNT_ID = env.CF_ACCOUNT_ID;
		}

		// Browserbase credentials for container_web_crawl (CDP anti-detection browsing)
		if (env.BROWSERBASE_API_KEY) {
			envVars.BROWSERBASE_API_KEY = env.BROWSERBASE_API_KEY;
			if (env.BROWSERBASE_PROJECT_ID) {
				envVars.BROWSERBASE_PROJECT_ID = env.BROWSERBASE_PROJECT_ID;
			}
		}

		// OTel tracing — only pass when endpoint is configured.
		// Auth header is nested: no endpoint → no auth token in container.
		if (env.OTEL_EXPORTER_OTLP_ENDPOINT) {
			envVars.OTEL_EXPORTER_OTLP_ENDPOINT = env.OTEL_EXPORTER_OTLP_ENDPOINT;
			if (env.OTEL_EXPORTER_OTLP_HEADERS_AUTH) {
				envVars.OTEL_EXPORTER_OTLP_HEADERS_AUTH = env.OTEL_EXPORTER_OTLP_HEADERS_AUTH;
			}
		}

		await stub.start({
			envVars,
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
	start: (opts: { envVars: Record<string, string>; enableInternet: boolean }) => Promise<void>;
	destroy: () => Promise<void>;
}
