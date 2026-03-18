/**
 * OpenClawContainer — spawns an offline sandbox container for Worker-driven execution.
 *
 * Equip Architecture: The Worker drives the agent loop. The container is an
 * offline execution sandbox that runs shell commands and returns output.
 *
 * Security properties:
 * - enableInternet: false — container has zero outbound network
 * - Only 2 env vars: SESSION_ID (audit tracking) and OPENCLAW_HOME (config path)
 * - No credentials, no API keys, no auth tokens
 * - All external API calls happen in the Worker, never in the container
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
 * Bindings the container spawner needs — only Cloudflare bindings and
 * non-secret config. No Worker secrets appear here.
 */
export interface OpenClawContainerEnv {
	/** Cloudflare Containers API binding (typed as unknown until SDK types land). */
	CONTAINERS: unknown;

	/** R2 bucket for skill bundles — mounted read-only at /root/skills. */
	R2_SKILLS: R2Bucket;

	/** R2 bucket for session state — mounted read-write at /root/.sessions. */
	R2_SESSIONS: R2Bucket;
}

/** Parameters for spawning a single container session. */
export interface ContainerSpawnParams {
	/** Unique session identifier passed to the container for audit tracking. */
	sessionId: string;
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
 * Spawns an offline OpenClaw container for Worker-driven execution.
 *
 * The container receives NO credentials — only a session ID and config path.
 * The Worker runs shell commands via container.exec() and reads/writes files
 * via R2 mounts. The container never makes HTTP calls.
 */
export async function createOpenClawContainer(
	env: OpenClawContainerEnv,
	params: ContainerSpawnParams,
): Promise<ContainerInstance> {
	if (!env.CONTAINERS) {
		throw new Error("CONTAINERS binding not configured — check wrangler.toml");
	}

	const binding = env.CONTAINERS as unknown as ContainersBinding;

	try {
		const container = await binding.create({
			image: "moltworker-openclaw:latest",
			enableInternet: false, // Security: container is fully offline. All external calls via Worker.
			defaultSleepAfter: "10m",
			env: {
				// Only 2 env vars — no credentials, no URLs, no tokens
				SESSION_ID: params.sessionId,
				OPENCLAW_HOME: "/root/.openclaw",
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
