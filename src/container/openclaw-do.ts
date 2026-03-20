import { Container } from "@cloudflare/containers";
import type { Env } from "../types";

/**
 * OpenClawContainer Durable Object — wraps the Cloudflare Container lifecycle.
 *
 * This class is the DO that Wrangler requires exported from the entrypoint.
 * Declarative properties set defaults; per-session overrides (env vars, etc.)
 * are applied at start() time by createOpenClawContainer().
 *
 * Security: enableInternet is true (container calls Worker MCP + LLM proxy),
 * but the container never receives real API keys — only SANDBOX_AUTH_TOKEN
 * and a placeholder OPENAI_API_KEY.
 */
export class OpenClawContainer extends Container<Env> {
	enableInternet = true;
	sleepAfter = "10m";

	override onStart() {
		// Set R2 FUSE mount credentials as container env vars.
		// These are S3-compatible credentials scoped to R2 only — no LLM keys.
		this.envVars = {
			AWS_ACCESS_KEY_ID: this.env.R2_ACCESS_KEY_ID,
			AWS_SECRET_ACCESS_KEY: this.env.R2_SECRET_ACCESS_KEY,
			CF_ACCOUNT_ID: this.env.CF_ACCOUNT_ID,
		};
		console.log("OpenClaw container started");
	}

	override onStop(params: { exitCode?: number; reason?: string }) {
		console.log(`OpenClaw container stopped: reason=${params.reason} exit=${params.exitCode}`);
	}

	override onError(error: unknown) {
		console.error("OpenClaw container error:", error);
	}
}
