import { describe, expect, it, vi } from "vitest";
import {
	PROACTIVE_MODE_KV_KEY,
	SetProactiveModeSchema,
	setProactiveMode,
} from "../../src/tools/proactive-mode";

function makeKv() {
	const store: Record<string, string> = {};
	return {
		get: vi.fn().mockImplementation((key: string) => Promise.resolve(store[key] ?? null)),
		put: vi.fn().mockImplementation((key: string, value: string) => {
			store[key] = value;
			return Promise.resolve();
		}),
		_store: store,
	};
}

describe("set_proactive_mode", () => {
	it("sets KV to 'paused' with 24h TTL and returns confirmation", async () => {
		const kv = makeKv();
		const result = await setProactiveMode({ mode: "paused" }, { KV: kv as unknown as KVNamespace });

		expect(kv.put).toHaveBeenCalledWith(PROACTIVE_MODE_KV_KEY, "paused", { expirationTtl: 86400 });
		const parsed = JSON.parse(result.content);
		expect(parsed.status).toBe("ok");
		expect(parsed.mode).toBe("paused");
		expect(parsed.message).toContain("paused");
	});

	it("sets KV to 'active' without TTL and returns confirmation", async () => {
		const kv = makeKv();
		const result = await setProactiveMode({ mode: "active" }, { KV: kv as unknown as KVNamespace });

		expect(kv.put).toHaveBeenCalledWith(PROACTIVE_MODE_KV_KEY, "active", undefined);
		const parsed = JSON.parse(result.content);
		expect(parsed.status).toBe("ok");
		expect(parsed.mode).toBe("active");
		expect(parsed.message).toContain("active");
	});

	it("rejects invalid mode values", () => {
		const result = SetProactiveModeSchema.safeParse({ mode: "invalid" });
		expect(result.success).toBe(false);
	});

	it("rejects missing mode", () => {
		const result = SetProactiveModeSchema.safeParse({});
		expect(result.success).toBe(false);
	});

	it("KV key constant matches expected value", () => {
		expect(PROACTIVE_MODE_KV_KEY).toBe("proactive-mode");
	});
});
