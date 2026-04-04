import { Container } from "@cloudflare/containers";
import type { Env } from "../types";
import { EXTENSIONS_STORAGE_KEY, MAX_EXTENSIONS, shouldStopContainer } from "./activity-policy";
import { ACTIVE_CONTAINER_KV_KEY } from "./openclaw-container";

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
 *
 * Timeout: onActivityExpired() override self-extends while the container
 * process is still running. Hard cap at MAX_EXTENSIONS × sleepAfter (2h).
 * See shouldStopContainer() for the decision logic.
 */
export class OpenClawContainer extends Container<Env> {
	enableInternet = true;
	sleepAfter = "10m";

	/**
	 * Override: don't kill the container while OpenClaw is still processing.
	 *
	 * The SDK's alarm handler calls renewActivityTimeout() unconditionally
	 * after this method returns (container.js line 884), so returning without
	 * calling this.stop() extends the container lifetime by another sleepAfter.
	 *
	 * Safety: hard cap at MAX_EXTENSIONS (2 hours) to prevent stuck containers
	 * from running forever. Extension count persisted in DO storage to survive
	 * DO eviction/reconstruction.
	 */
	override async onActivityExpired() {
		let status = "unknown";
		try {
			const state = await this.getState();
			status = state.status;
		} catch (err) {
			// getState() reads from DO storage — if it fails, default to extend.
			// Killing a running container is worse than one extra extension cycle.
			console.error("onActivityExpired: getState() failed, defaulting to extend:", err);
		}

		// Extension counter — wrapped in try/catch because ctx.storage can fail
		// for the same reasons getState() can. Default to extensions=1 (safe side).
		let extensions = 1;
		try {
			extensions = ((await this.ctx.storage.get<number>(EXTENSIONS_STORAGE_KEY)) ?? 0) + 1;
			await this.ctx.storage.put(EXTENSIONS_STORAGE_KEY, extensions);
		} catch (storageErr) {
			console.error(
				"onActivityExpired: DO storage read/write failed, assuming extensions=1:",
				storageErr,
			);
		}

		const decision = shouldStopContainer(status, extensions, MAX_EXTENSIONS);

		if (decision === "stop") {
			console.log(`Container activity expired, state=${status} — stopping`);
			try {
				await this.stop();
			} catch (stopErr) {
				console.error("onActivityExpired: this.stop() failed:", stopErr);
			}
			return;
		}

		if (decision === "max-exceeded") {
			console.log(`Container exceeded max extensions (${MAX_EXTENSIONS}) — force stopping`);
			try {
				await this.stop();
			} catch (stopErr) {
				console.error("onActivityExpired: this.stop() failed after max extensions:", stopErr);
			}
			return;
		}

		console.log(
			`Container activity expired but state=${status} — extending (${extensions}/${MAX_EXTENSIONS})`,
		);
		// SDK calls renewActivityTimeout() after we return — no manual renewal needed
	}

	override onStart() {
		// Reset extension counter for the new session — DO storage persists across
		// sessions, so a reused DO would start with stale count from previous session.
		this.ctx.storage.delete(EXTENSIONS_STORAGE_KEY);
		console.log("OpenClaw container started");
	}

	override async onStop(params: { exitCode?: number; reason?: string }) {
		console.log(`OpenClaw container stopped: reason=${params.reason} exit=${params.exitCode}`);
		// Clear active container KV so the control proxy doesn't try to reach a dead container
		try {
			await this.env.KV.delete(ACTIVE_CONTAINER_KV_KEY);
		} catch (kvErr) {
			console.error(
				`[openclaw-do] KV cleanup on stop failed: ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
			);
		}
	}

	override onError(error: unknown) {
		console.error("OpenClaw container error:", error);
	}
}
