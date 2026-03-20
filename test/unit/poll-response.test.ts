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
		expect(POLL_INTERVAL_MS).toBe(10_000);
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

	it("retries on transient R2 errors", async () => {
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

	it("uses default timeout and interval when not specified", async () => {
		const r2 = makeMockR2();
		r2.get.mockResolvedValue({ text: async () => "Done" });

		// Call without optional params — uses defaults
		const result = await pollForResponse(r2 as unknown as R2Bucket, "key");

		expect(result).toBe("Done");
	});
});
