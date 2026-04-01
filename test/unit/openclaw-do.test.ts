import { describe, expect, it } from "vitest";
import {
	EXTENSIONS_STORAGE_KEY,
	MAX_EXTENSIONS,
	shouldStopContainer,
} from "../../src/container/activity-policy";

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

		it("max-exceeded on first call when maxExtensions is 0", () => {
			expect(shouldStopContainer("healthy", 1, 0)).toBe("max-exceeded");
		});

		it("works with custom maxExtensions values", () => {
			expect(shouldStopContainer("healthy", 5, 100)).toBe("extend");
			expect(shouldStopContainer("healthy", 101, 100)).toBe("max-exceeded");
		});

		it("returns extend for NaN extensions (fail-open — safer than killing)", () => {
			// NaN > maxExtensions is false, so function returns "extend"
			// This documents the fail-open behavior for corrupt DO storage data
			expect(shouldStopContainer("healthy", Number.NaN, MAX_EXTENSIONS)).toBe("extend");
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

		it("EXTENSIONS_STORAGE_KEY is stable (changing it resets counters in production)", () => {
			expect(EXTENSIONS_STORAGE_KEY).toBe("__openclaw_extensions");
		});
	});
});
