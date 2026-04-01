import { describe, expect, it } from "vitest";
import { MAX_EXTENSIONS, shouldStopContainer } from "../../src/container/activity-policy";

describe("OpenClawContainer", () => {
	describe("shouldStopContainer", () => {
		it('returns "stop" when state is "stopped"', () => {
			expect(shouldStopContainer("stopped", 0, MAX_EXTENSIONS)).toBe("stop");
		});

		it('returns "stop" when state is "stopped_with_code"', () => {
			expect(shouldStopContainer("stopped_with_code", 0, MAX_EXTENSIONS)).toBe("stop");
		});

		it('returns "extend" when state is "healthy"', () => {
			expect(shouldStopContainer("healthy", 0, MAX_EXTENSIONS)).toBe("extend");
		});

		it('returns "extend" when state is "running"', () => {
			expect(shouldStopContainer("running", 0, MAX_EXTENSIONS)).toBe("extend");
		});

		it('returns "extend" when state is "stopping" (transitional — still shutting down)', () => {
			expect(shouldStopContainer("stopping", 0, MAX_EXTENSIONS)).toBe("extend");
		});

		it('returns "extend" for unknown state (defensive — better than killing)', () => {
			expect(shouldStopContainer("unknown", 0, MAX_EXTENSIONS)).toBe("extend");
		});

		it('returns "max-exceeded" when extensions exceed max', () => {
			expect(shouldStopContainer("healthy", MAX_EXTENSIONS + 1, MAX_EXTENSIONS)).toBe(
				"max-exceeded",
			);
		});

		it("extends at exactly MAX_EXTENSIONS (boundary — not yet exceeded)", () => {
			expect(shouldStopContainer("healthy", MAX_EXTENSIONS, MAX_EXTENSIONS)).toBe("extend");
		});

		it("stops at MAX_EXTENSIONS + 1 (boundary — just exceeded)", () => {
			expect(shouldStopContainer("healthy", MAX_EXTENSIONS + 1, MAX_EXTENSIONS)).toBe(
				"max-exceeded",
			);
		});

		it("stopped state takes priority over max-exceeded", () => {
			// Even if extensions exceed max, a stopped container should return "stop" not "max-exceeded"
			expect(shouldStopContainer("stopped", MAX_EXTENSIONS + 1, MAX_EXTENSIONS)).toBe("stop");
		});
	});

	describe("constants", () => {
		it("MAX_EXTENSIONS is 12 (2-hour hard cap at 10m intervals)", () => {
			expect(MAX_EXTENSIONS).toBe(12);
		});
	});
});
