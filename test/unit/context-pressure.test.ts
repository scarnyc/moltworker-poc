import { describe, expect, it } from "vitest";
import {
	type PressureDeps,
	checkContextPressure,
	trackTokenUsage,
} from "../../src/services/context-pressure";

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

	it("sets warning level at 140K prompt tokens", async () => {
		const { deps, store } = createKvStub();

		await trackTokenUsage("sess-w", { prompt_tokens: 140_000, completion_tokens: 100 }, deps);

		const entry = JSON.parse(store["session:sess-w:context_usage"]);
		expect(entry.pressureLevel).toBe("warning");
	});

	it("sets critical level at 170K prompt tokens", async () => {
		const { deps, store } = createKvStub();

		await trackTokenUsage("sess-c", { prompt_tokens: 170_000, completion_tokens: 100 }, deps);

		const entry = JSON.parse(store["session:sess-c:context_usage"]);
		expect(entry.pressureLevel).toBe("critical");
	});

	it("uses 2-hour TTL on KV writes", async () => {
		const { deps, puts } = createKvStub();

		await trackTokenUsage("sess-t", { prompt_tokens: 10_000, completion_tokens: 100 }, deps);

		expect(puts).toHaveLength(1);
		expect(puts[0].options).toEqual({ expirationTtl: 7200 });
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

		await trackTokenUsage("sess-w2", { prompt_tokens: 145_000, completion_tokens: 100 }, deps);

		const result = await checkContextPressure("sess-w2", deps);
		expect(result).not.toBeNull();
		expect(result).toContain("[CONTEXT PRESSURE: WARNING]");
		expect(result).toContain("70%");
		expect(result).toContain("mem_observe");
	});

	it("returns critical message at critical level", async () => {
		const { deps } = createKvStub();

		await trackTokenUsage("sess-c2", { prompt_tokens: 180_000, completion_tokens: 100 }, deps);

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
});
