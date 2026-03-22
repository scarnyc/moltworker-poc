import { Container } from "@cloudflare/containers";
import type { Env } from "../types";

/**
 * OpenClawContainer Durable Object — wraps the Cloudflare Container lifecycle.
 *
 * This class is the DO that Wrangler requires exported from the entrypoint.
 * Declarative properties set defaults; per-session overrides (env vars, etc.)
 * are applied at start() time by createOpenClawContainer().
 *
 * Security: enableInternet is true (container calls Worker MCP + LLM proxy).
 * Container receives no LLM/SaaS API keys — OPENAI_API_KEY is "placeholder".
 * R2 FUSE credentials (scoped to R2 storage only) are injected when available.
 */
export class OpenClawContainer extends Container<Env> {
	enableInternet = true;
	sleepAfter = "10m";

	override onStart() {
		// NOTE: R2 FUSE credentials are now injected via envVars in
		// createOpenClawContainer() — NOT here. onStart() runs AFTER
		// startContainerIfNotRunning(), so setting this.envVars here
		// is too late (the container has already started).
		console.log("OpenClaw container started");
	}

	override onStop(params: { exitCode?: number; reason?: string }) {
		console.log(`OpenClaw container stopped: reason=${params.reason} exit=${params.exitCode}`);
	}

	override onError(error: unknown) {
		console.error("OpenClaw container error:", error);
	}
}
