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
		// Inject R2 FUSE mount credentials if all three are set.
		// These are S3-compatible credentials scoped to R2 only — no LLM keys.
		// Unlike OPENAI_API_KEY (placeholder), these are real credentials.
		// The entrypoint.sh SKIP branch handles the case when they are absent.
		const r2KeyId = this.env.R2_ACCESS_KEY_ID;
		const r2Secret = this.env.R2_SECRET_ACCESS_KEY;
		const cfAccountId = this.env.CF_ACCOUNT_ID;

		if (r2KeyId && r2Secret && cfAccountId) {
			this.envVars = {
				AWS_ACCESS_KEY_ID: r2KeyId,
				AWS_SECRET_ACCESS_KEY: r2Secret,
				CF_ACCOUNT_ID: cfAccountId,
			};
		} else {
			const missing = [
				!r2KeyId && "R2_ACCESS_KEY_ID",
				!r2Secret && "R2_SECRET_ACCESS_KEY",
				!cfAccountId && "CF_ACCOUNT_ID",
			]
				.filter(Boolean)
				.join(", ");
			console.warn(
				`OpenClaw container: R2 FUSE env vars missing (${missing}) — mounts will be skipped`,
			);
		}

		console.log("OpenClaw container started");
	}

	override onStop(params: { exitCode?: number; reason?: string }) {
		console.log(`OpenClaw container stopped: reason=${params.reason} exit=${params.exitCode}`);
	}

	override onError(error: unknown) {
		console.error("OpenClaw container error:", error);
	}
}
