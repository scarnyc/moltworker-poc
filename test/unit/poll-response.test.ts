import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	POLL_INTERVAL_MS,
	POLL_TIMEOUT_MS,
	pollForResponse,
} from "../../src/services/poll-response";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMockR2() {
	return {
		get: vi.fn(),
		put: vi.fn(),
		delete: vi.fn(),
		list: vi.fn(),
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("pollForResponse", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("exports expected polling constants", () => {
		expect(POLL_INTERVAL_MS).toBe(5_000);
		expect(POLL_TIMEOUT_MS).toBe(300_000);
	});

	it("returns content immediately when R2 object exists", async () => {
		const r2 = makeMockR2();
		r2.get.mockResolvedValue({ text: async () => "Hello from OpenClaw" });

		const result = await pollForResponse(
			r2 as unknown as R2Bucket,
			"sessions/test/current/response.md",
			60_000,
			1_000,
		);

		expect(result).toBe("Hello from OpenClaw");
		expect(r2.get).toHaveBeenCalledOnce();
		expect(r2.get).toHaveBeenCalledWith("sessions/test/current/response.md");
	});

	it("returns content when R2 object appears after delay", async () => {
		const r2 = makeMockR2();
		let callCount = 0;
		r2.get.mockImplementation(async () => {
			callCount++;
			if (callCount < 3) return null;
			return { text: async () => "Delayed response" };
		});

		const promise = pollForResponse(r2 as unknown as R2Bucket, "key", 60_000, 1_000);

		// Advance past first two intervals where get returns null
		await vi.advanceTimersByTimeAsync(2_500);

		const result = await promise;
		expect(result).toBe("Delayed response");
		expect(r2.get).toHaveBeenCalledTimes(3);
	});

	it("returns null on timeout", async () => {
		const r2 = makeMockR2();
		r2.get.mockResolvedValue(null);

		const promise = pollForResponse(r2 as unknown as R2Bucket, "key", 5_000, 1_000);

		// Advance past the 5s timeout
		await vi.advanceTimersByTimeAsync(6_000);

		const result = await promise;
		expect(result).toBeNull();
	});

	it("retries on transient R2 errors and recovers", async () => {
		const r2 = makeMockR2();
		let callCount = 0;
		r2.get.mockImplementation(async () => {
			callCount++;
			if (callCount === 1) throw new Error("Transient R2 error");
			return { text: async () => "Recovered" };
		});

		const promise = pollForResponse(r2 as unknown as R2Bucket, "key", 60_000, 1_000);

		// Advance past the retry interval
		await vi.advanceTimersByTimeAsync(1_500);

		const result = await promise;
		expect(result).toBe("Recovered");
		expect(r2.get).toHaveBeenCalledTimes(2);
	});

	it("resets consecutive error count after a successful call", async () => {
		const r2 = makeMockR2();
		let callCount = 0;
		r2.get.mockImplementation(async () => {
			callCount++;
			// Errors on calls 1-3, then null (success), then errors 5-7, then response
			if (callCount <= 3) throw new Error(`Error ${callCount}`);
			if (callCount === 4) return null;
			if (callCount <= 7) throw new Error(`Error ${callCount}`);
			return { text: async () => "Finally" };
		});

		const promise = pollForResponse(r2 as unknown as R2Bucket, "key", 60_000, 1_000);
		await vi.advanceTimersByTimeAsync(8_500);

		const result = await promise;
		// Should NOT have thrown — consecutive count reset at call 4
		expect(result).toBe("Finally");
	});

	it("throws after MAX_CONSECUTIVE_ERRORS (5) consecutive R2 failures", async () => {
		const r2 = makeMockR2();
		r2.get.mockRejectedValue(new Error("Persistent R2 failure"));

		const promise = pollForResponse(r2 as unknown as R2Bucket, "key", 60_000, 1_000);

		// Attach the rejection handler BEFORE advancing timers to avoid unhandled rejection
		const assertion = expect(promise).rejects.toThrow(
			"R2 polling failed after 5 consecutive errors",
		);

		// Advance enough for 5 attempts (each takes ~1s interval)
		await vi.advanceTimersByTimeAsync(5_500);

		await assertion;
	});

	it("uses default timeout and interval when not specified", async () => {
		const r2 = makeMockR2();
		r2.get.mockResolvedValue({ text: async () => "Done" });

		// Call without optional params — uses defaults
		const result = await pollForResponse(r2 as unknown as R2Bucket, "key");

		expect(result).toBe("Done");
	});
});
