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
		console.log("OpenClaw container started");
	}

	override onStop(params: { exitCode?: number; reason?: string }) {
		console.log(`OpenClaw container stopped: reason=${params.reason} exit=${params.exitCode}`);
	}

	override onError(error: unknown) {
		console.error("OpenClaw container error:", error);
	}
}
