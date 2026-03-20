/**
 * Loop guard (Invariant #11).
 *
 * Tracks identical tool calls per session using SHA-256 fingerprints.
 * Warns at 3 repetitions, blocks at 5 — prevents infinite agent loops.
 */

export interface LoopGuardConfig {
	readonly warnThreshold: number;
	readonly blockThreshold: number;
	readonly windowMs?: number;
}

export const DEFAULT_LOOP_GUARD: Readonly<LoopGuardConfig> = Object.freeze({
	warnThreshold: 3,
	blockThreshold: 5,
	windowMs: 60_000,
});

export type LoopGuardResult = "allow" | "warn" | "block";

export class LoopGuard {
	private readonly counters = new Map<string, Map<string, number[]>>();
	private readonly config: LoopGuardConfig;

	constructor(config: LoopGuardConfig = DEFAULT_LOOP_GUARD) {
		this.config = config;
	}

	async check(
		sessionId: string,
		toolName: string,
		args: Record<string, unknown>,
	): Promise<LoopGuardResult> {
		const now = Date.now();
		const windowMs = this.config.windowMs ?? 60_000;
		const windowStart = now - windowMs;
		const fingerprint = await LoopGuard.fingerprint(toolName, args);
		const key = `${sessionId}:${fingerprint}`;

		let sessionCounters = this.counters.get(sessionId);
		if (!sessionCounters) {
			sessionCounters = new Map();
			this.counters.set(sessionId, sessionCounters);
		}

		// Get timestamps for this fingerprint, prune old ones
		let timestamps = sessionCounters.get(key) ?? [];
		timestamps = timestamps.filter((t) => t > windowStart);
		timestamps.push(now);
		sessionCounters.set(key, timestamps);

		const count = timestamps.length;

		if (count >= this.config.blockThreshold) {
			return "block";
		}
		if (count >= this.config.warnThreshold) {
			return "warn";
		}
		return "allow";
	}

	static async fingerprint(toolName: string, args: Record<string, unknown>): Promise<string> {
		const input = `${toolName}:${JSON.stringify(args)}`;
		const encoded = new TextEncoder().encode(input);
		const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
		const hashArray = Array.from(new Uint8Array(hashBuffer));
		return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
	}

	reset(sessionId: string): void {
		this.counters.delete(sessionId);
	}
}
