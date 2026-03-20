import { describe, expect, it } from "vitest";
import { LoopGuard } from "../../src/security/loop-guard";

describe("Loop Guard (Invariant #11)", () => {
	it("returns 'allow' on first call", async () => {
		const guard = new LoopGuard();
		const result = await guard.check("s1", "tool_a", { q: "hello" });
		expect(result).toBe("allow");
	});

	it("returns 'warn' at the 3rd identical call", async () => {
		const guard = new LoopGuard();
		await guard.check("s1", "tool_a", { q: "hello" }); // 1
		await guard.check("s1", "tool_a", { q: "hello" }); // 2
		const result = await guard.check("s1", "tool_a", { q: "hello" }); // 3
		expect(result).toBe("warn");
	});

	it("returns 'block' at the 5th identical call", async () => {
		const guard = new LoopGuard();
		await guard.check("s1", "tool_a", { q: "hello" }); // 1
		await guard.check("s1", "tool_a", { q: "hello" }); // 2
		await guard.check("s1", "tool_a", { q: "hello" }); // 3
		await guard.check("s1", "tool_a", { q: "hello" }); // 4
		const result = await guard.check("s1", "tool_a", { q: "hello" }); // 5
		expect(result).toBe("block");
	});

	it("allows calls with different args (different fingerprint)", async () => {
		const guard = new LoopGuard();
		await guard.check("s1", "tool_a", { q: "hello" });
		await guard.check("s1", "tool_a", { q: "hello" });
		// Third call with DIFFERENT args should be fresh
		const result = await guard.check("s1", "tool_a", { q: "world" });
		expect(result).toBe("allow");
	});

	it("keeps different sessions independent", async () => {
		const guard = new LoopGuard();
		// Fill up session s1
		for (let i = 0; i < 5; i++) {
			await guard.check("s1", "tool_a", { q: "hello" });
		}
		// Session s2 should be fresh
		const result = await guard.check("s2", "tool_a", { q: "hello" });
		expect(result).toBe("allow");
	});

	it("treats different tools with same args as different", async () => {
		const guard = new LoopGuard();
		await guard.check("s1", "tool_a", { q: "hello" });
		await guard.check("s1", "tool_a", { q: "hello" });
		// Different tool name with same args
		const result = await guard.check("s1", "tool_b", { q: "hello" });
		expect(result).toBe("allow");
	});

	it("produces deterministic fingerprints", async () => {
		const fp1 = await LoopGuard.fingerprint("tool_a", { q: "hello" });
		const fp2 = await LoopGuard.fingerprint("tool_a", { q: "hello" });
		expect(fp1).toBe(fp2);
	});

	it("produces SHA-256 hex string fingerprint (64 chars)", async () => {
		const fp = await LoopGuard.fingerprint("tool_a", { q: "hello" });
		expect(fp).toHaveLength(64);
		expect(fp).toMatch(/^[0-9a-f]{64}$/);
	});

	it("resets a session's counters", async () => {
		const guard = new LoopGuard();
		for (let i = 0; i < 4; i++) {
			await guard.check("s1", "tool_a", { q: "hello" });
		}
		guard.reset("s1");
		const result = await guard.check("s1", "tool_a", { q: "hello" });
		expect(result).toBe("allow");
	});

	it("respects custom thresholds", async () => {
		const guard = new LoopGuard({ warnThreshold: 2, blockThreshold: 3 });
		await guard.check("s1", "tool_a", {}); // 1 - allow
		const warn = await guard.check("s1", "tool_a", {}); // 2 - warn
		expect(warn).toBe("warn");
		const block = await guard.check("s1", "tool_a", {}); // 3 - block
		expect(block).toBe("block");
	});
});
