/**
 * Per-session rate limiter (Invariant #9).
 *
 * Sliding-window rate limiter using in-memory timestamp arrays.
 *
 * LIMITATION: State is ephemeral — it resets when the Worker isolate is recycled.
 * This provides within-invocation burst protection only. Durable cross-request rate
 * limiting is enforced by Cloudflare AI Gateway (the primary control).
 *
 * If multi-tenant or cross-request durability is needed, migrate to KV-backed
 * sliding window: key pattern `rate:${sessionId}`, value = JSON timestamp array,
 * TTL = 120s. Accept eventual consistency as acceptable for rate limiting.
 */

export interface RateLimiterConfig {
	readonly maxRequestsPerMinute: number;
	readonly windowMs: number;
}

export const DEFAULT_RATE_LIMIT: Readonly<RateLimiterConfig> = Object.freeze({
	maxRequestsPerMinute: 60,
	windowMs: 60_000,
});

export interface RateLimitResult {
	readonly allowed: boolean;
	readonly retryAfterMs?: number;
	readonly remaining: number;
}

export class SessionRateLimiter {
	private readonly windows = new Map<string, number[]>();
	private readonly config: RateLimiterConfig;
	private readonly MAX_SESSIONS = 1000;

	constructor(config: RateLimiterConfig = DEFAULT_RATE_LIMIT) {
		this.config = config;
	}

	check(sessionId: string): RateLimitResult {
		const now = Date.now();
		const windowStart = now - this.config.windowMs;

		// Evict stale sessions to prevent unbounded memory growth
		if (this.windows.size > this.MAX_SESSIONS) {
			this.pruneStale(windowStart);
		}

		// Get or create window
		let timestamps = this.windows.get(sessionId);
		if (!timestamps) {
			timestamps = [];
			this.windows.set(sessionId, timestamps);
		}

		// Prune expired timestamps
		const active = timestamps.filter((t) => t > windowStart);
		this.windows.set(sessionId, active);

		if (active.length >= this.config.maxRequestsPerMinute) {
			const oldestInWindow = active[0] ?? now;
			const retryAfterMs = oldestInWindow + this.config.windowMs - now;
			return {
				allowed: false,
				retryAfterMs: Math.max(0, retryAfterMs),
				remaining: 0,
			};
		}

		active.push(now);
		return {
			allowed: true,
			remaining: this.config.maxRequestsPerMinute - active.length,
		};
	}

	private pruneStale(windowStart: number): void {
		for (const [id, timestamps] of this.windows) {
			const active = timestamps.filter((t) => t > windowStart);
			if (active.length === 0) {
				this.windows.delete(id);
			}
		}
	}

	/** Reset a session's rate limit (for testing) */
	reset(sessionId: string): void {
		this.windows.delete(sessionId);
	}
}
