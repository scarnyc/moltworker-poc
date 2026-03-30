import { describe, expect, it, vi } from "vitest";
import { snapshotBehavioralFiles } from "../../src/handlers/scheduled";
import { BEHAVIORAL_FILES } from "../../src/handlers/workspace-validator";

describe("pre-session workspace snapshot", () => {
	it("snapshots behavioral workspace files to R2 before session", async () => {
		const putMock = vi.fn().mockResolvedValue(undefined);
		const getMock = vi.fn().mockResolvedValue({ text: async () => "file content" });
		const r2 = { put: putMock, get: getMock } as unknown as R2Bucket;

		await snapshotBehavioralFiles(r2, "sess-123");

		// Should attempt to get each behavioral file
		for (const file of BEHAVIORAL_FILES) {
			expect(getMock).toHaveBeenCalledWith(`workspace/${file}`);
		}
		// Should put snapshots for each file that exists
		expect(putMock).toHaveBeenCalledWith("workspace-snapshots/sess-123/SOUL.md", "file content");
		expect(putMock).toHaveBeenCalledWith("workspace-snapshots/sess-123/USER.md", "file content");
	});

	it("skips files that do not exist in R2", async () => {
		const putMock = vi.fn().mockResolvedValue(undefined);
		const getMock = vi.fn().mockResolvedValue(null); // all files missing
		const r2 = { put: putMock, get: getMock } as unknown as R2Bucket;

		await snapshotBehavioralFiles(r2, "sess-missing");

		expect(getMock).toHaveBeenCalledTimes(BEHAVIORAL_FILES.length);
		expect(putMock).not.toHaveBeenCalled();
	});

	it("continues on error for individual files (best-effort)", async () => {
		let callCount = 0;
		const getMock = vi.fn().mockImplementation(async () => {
			callCount++;
			if (callCount === 1) throw new Error("R2 transient error");
			return { text: async () => "content" };
		});
		const putMock = vi.fn().mockResolvedValue(undefined);
		const r2 = { put: putMock, get: getMock } as unknown as R2Bucket;

		// Should not throw even if one file fails
		await snapshotBehavioralFiles(r2, "sess-err");

		// First file threw, rest should still be attempted
		expect(getMock).toHaveBeenCalledTimes(BEHAVIORAL_FILES.length);
		// All files after the first should have been put (BEHAVIORAL_FILES.length - 1)
		expect(putMock).toHaveBeenCalledTimes(BEHAVIORAL_FILES.length - 1);
	});

	it("uses correct R2 key prefix for snapshots", async () => {
		const putMock = vi.fn().mockResolvedValue(undefined);
		const getMock = vi
			.fn()
			.mockResolvedValueOnce({ text: async () => "soul content" })
			.mockResolvedValue(null);
		const r2 = { put: putMock, get: getMock } as unknown as R2Bucket;

		await snapshotBehavioralFiles(r2, "briefing-2026-03-30-abc");

		expect(putMock).toHaveBeenCalledWith(
			"workspace-snapshots/briefing-2026-03-30-abc/SOUL.md",
			"soul content",
		);
	});
});
