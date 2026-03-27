import { describe, expect, it } from "vitest";
import {
	type PressureDeps,
	checkContextPressure,
	trackTokenUsage,
} from "../../src/services/context-pressure";
import {
	CONTEXT_PRESSURE_CRITICAL,
	CONTEXT_PRESSURE_WARNING,
	CONTEXT_WINDOW_TOKENS,
} from "../../src/session/types";

// Compute threshold tokens from constants (not hardcoded)
const WARNING_TOKENS = Math.ceil(CONTEXT_WINDOW_TOKENS * CONTEXT_PRESSURE_WARNING);
const CRITICAL_TOKENS = Math.ceil(CONTEXT_WINDOW_TOKENS * CONTEXT_PRESSURE_CRITICAL);

/**
 * In-memory KV stub for dependency injection.
 * Tracks put calls so we can assert on TTL, key patterns, and stored values.
 */
function createKvStub(initial: Record<string, string> = {}): {
	deps: PressureDeps;
	store: Record<string, string>;
	puts: Array<{ key: string; value: string; options?: { expirationTtl: number } }>;
} {
	const store: Record<string, string> = { ...initial };
	const puts: Array<{ key: string; value: string; options?: { expirationTtl: number } }> = [];
	return {
		deps: {
			kvGet: async (key: string) => store[key] ?? null,
			kvPut: async (key: string, value: string, options?: { expirationTtl: number }) => {
				store[key] = value;
				puts.push({ key, value, options });
			},
		},
		store,
		puts,
	};
}

describe("Context Pressure Service", () => {
	// ── trackTokenUsage ──────────────────────────────────────────────

	it("creates new entry on first call", async () => {
		const { deps, store } = createKvStub();

		await trackTokenUsage("sess-1", { prompt_tokens: 50_000, completion_tokens: 1_000 }, deps);

		const raw = store["session:sess-1:context_usage"];
		expect(raw).toBeDefined();
		const entry = JSON.parse(raw);
		expect(entry.maxPromptTokens).toBe(50_000);
		expect(entry.totalCompletionTokens).toBe(1_000);
		expect(entry.llmCallCount).toBe(1);
		expect(entry.pressureLevel).toBe("normal");
		expect(entry.lastUpdatedAt).toBeDefined();
	});

	it("updates maxPromptTokens with Math.max across calls", async () => {
		const { deps, store } = createKvStub();

		// First call with high prompt tokens
		await trackTokenUsage("sess-2", { prompt_tokens: 100_000, completion_tokens: 500 }, deps);
		// Second call with lower prompt tokens (should NOT reduce max)
		await trackTokenUsage("sess-2", { prompt_tokens: 80_000, completion_tokens: 300 }, deps);

		const entry = JSON.parse(store["session:sess-2:context_usage"]);
		expect(entry.maxPromptTokens).toBe(100_000);
		expect(entry.totalCompletionTokens).toBe(800);
		expect(entry.llmCallCount).toBe(2);
	});

	it("sets warning level at WARNING_TOKENS prompt tokens", async () => {
		const { deps, store } = createKvStub();

		await trackTokenUsage("sess-w", { prompt_tokens: WARNING_TOKENS, completion_tokens: 100 }, deps);

		const entry = JSON.parse(store["session:sess-w:context_usage"]);
		expect(entry.pressureLevel).toBe("warning");
	});

	it("sets critical level at CRITICAL_TOKENS prompt tokens", async () => {
		const { deps, store } = createKvStub();

		await trackTokenUsage("sess-c", { prompt_tokens: CRITICAL_TOKENS, completion_tokens: 100 }, deps);

		const entry = JSON.parse(store["session:sess-c:context_usage"]);
		expect(entry.pressureLevel).toBe("critical");
	});

	it("uses 2-hour TTL on KV writes", async () => {
		const { deps, puts } = createKvStub();

		await trackTokenUsage("sess-t", { prompt_tokens: 10_000, completion_tokens: 100 }, deps);

		expect(puts).toHaveLength(1);
		expect(puts[0].options).toEqual({ expirationTtl: 7200 });
	});

	// ── Boundary values ─────────────────────────────────────────────

	it("returns normal at one token below warning threshold", async () => {
		const { deps, store } = createKvStub();

		await trackTokenUsage("sess-bw", { prompt_tokens: WARNING_TOKENS - 1, completion_tokens: 100 }, deps);

		const entry = JSON.parse(store["session:sess-bw:context_usage"]);
		expect(entry.pressureLevel).toBe("normal");
	});

	it("returns warning at one token below critical threshold", async () => {
		const { deps, store } = createKvStub();

		await trackTokenUsage("sess-bc", { prompt_tokens: CRITICAL_TOKENS - 1, completion_tokens: 100 }, deps);

		const entry = JSON.parse(store["session:sess-bc:context_usage"]);
		expect(entry.pressureLevel).toBe("warning");
	});

	// ── trackTokenUsage error handling ──────────────────────────────

	it("does not crash when kvPut throws", async () => {
		const deps: PressureDeps = {
			kvGet: async () => null,
			kvPut: async () => {
				throw new Error("KV write failed");
			},
		};

		// Should not throw — internal try-catch absorbs the error
		await expect(
			trackTokenUsage("sess-put-err", { prompt_tokens: 1_000, completion_tokens: 100 }, deps),
		).resolves.toBeUndefined();
	});

	it("does not crash when kvGet throws", async () => {
		const deps: PressureDeps = {
			kvGet: async () => {
				throw new Error("KV read failed");
			},
			kvPut: async () => {},
		};

		// Should not throw — internal try-catch absorbs the error
		await expect(
			trackTokenUsage("sess-get-err", { prompt_tokens: 1_000, completion_tokens: 100 }, deps),
		).resolves.toBeUndefined();
	});

	it("treats corrupted KV JSON as fresh start in trackTokenUsage", async () => {
		const { deps, store } = createKvStub({
			"session:sess-corrupt:context_usage": "NOT_VALID_JSON{{{",
		});

		await trackTokenUsage("sess-corrupt", { prompt_tokens: 5_000, completion_tokens: 200 }, deps);

		const entry = JSON.parse(store["session:sess-corrupt:context_usage"]);
		// Should treat as fresh — not accumulate from corrupted data
		expect(entry.maxPromptTokens).toBe(5_000);
		expect(entry.totalCompletionTokens).toBe(200);
		expect(entry.llmCallCount).toBe(1);
		expect(entry.pressureLevel).toBe("normal");
	});

	// ── checkContextPressure ─────────────────────────────────────────

	it("returns null when no KV entry exists", async () => {
		const { deps } = createKvStub();

		const result = await checkContextPressure("nonexistent", deps);
		expect(result).toBeNull();
	});

	it("returns null for normal pressure level", async () => {
		const { deps } = createKvStub();

		// Seed a normal entry
		await trackTokenUsage("sess-n", { prompt_tokens: 50_000, completion_tokens: 100 }, deps);

		const result = await checkContextPressure("sess-n", deps);
		expect(result).toBeNull();
	});

	it("returns warning message at warning level", async () => {
		const { deps } = createKvStub();

		await trackTokenUsage("sess-w2", { prompt_tokens: WARNING_TOKENS + 5_000, completion_tokens: 100 }, deps);

		const result = await checkContextPressure("sess-w2", deps);
		expect(result).not.toBeNull();
		expect(result).toContain("[CONTEXT PRESSURE: WARNING]");
		expect(result).toContain("70%");
		expect(result).toContain("mem_observe");
	});

	it("returns critical message at critical level", async () => {
		const { deps } = createKvStub();

		await trackTokenUsage("sess-c2", { prompt_tokens: CRITICAL_TOKENS + 10_000, completion_tokens: 100 }, deps);

		const result = await checkContextPressure("sess-c2", deps);
		expect(result).not.toBeNull();
		expect(result).toContain("[CONTEXT PRESSURE: CRITICAL]");
		expect(result).toContain("85%");
		expect(result).toContain("mem_observe");
	});

	it("treats KV errors as no pressure (returns null)", async () => {
		const failingDeps: PressureDeps = {
			kvGet: async () => {
				throw new Error("KV unavailable");
			},
			kvPut: async () => {
				throw new Error("KV unavailable");
			},
		};

		const result = await checkContextPressure("sess-err", failingDeps);
		expect(result).toBeNull();
	});

	it("returns null for corrupted JSON in checkContextPressure", async () => {
		const { deps } = createKvStub({
			"session:sess-bad-json:context_usage": "<<<CORRUPTED>>>",
		});

		const result = await checkContextPressure("sess-bad-json", deps);
		expect(result).toBeNull();
	});
});
