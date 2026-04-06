import { Container } from "@cloudflare/containers";
import type { Env } from "../types";

/**
 * CodeContainer Durable Object — wraps a Claude Code CLI container.
 *
 * Used by delegate_code_task to run coding tasks in a sandboxed environment.
 * Claude Code drives its own agent loop inside the container, reaching the
 * Worker via HTTP for LLM calls (AI Gateway proxy via Anthropic passthrough).
 *
 * Security properties:
 * - enableInternet: true (npm, pip, git need internet)
 * - NO service credentials injected (Invariant #1)
 * - ANTHROPIC_API_KEY = SANDBOX_AUTH_TOKEN (Worker proxy auth, not real key)
 * - R2 credentials scoped to storage only (S3 API for task I/O)
 * - CODE_DEPLOY_KEY stays in Worker — git push is Worker-side only (Invariant #8)
 *
 * Lifecycle: single-shot. No extension logic — container stops on timeout.
 */
export class CodeContainer extends Container<Env> {
	enableInternet = true;
	sleepAfter = "30m";

	override onStart() {
		console.log("Code container started");
	}

	override async onStop(params: { exitCode?: number; reason?: string }) {
		console.log(`Code container stopped: reason=${params.reason} exit=${params.exitCode}`);
	}

	override onError(error: unknown) {
		console.error("Code container error:", error);
	}
}
