import { describe, expect, it, vi } from "vitest";
import { workspaceLsTool } from "../../src/tools/workspace-ls";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockR2Bucket(
	objects: { key: string; size: number; uploaded: Date }[] = [],
	delimitedPrefixes: string[] = [],
): Pick<R2Bucket, "list"> {
	return {
		list: vi.fn().mockResolvedValue({
			objects,
			delimitedPrefixes,
		}),
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("workspace_ls tool", () => {
	it("does not require HITL confirmation", () => {
		expect(workspaceLsTool.requiresHitl).toBe(false);
	});

	it("lists files at workspace root (returns files + directories)", async () => {
		const mockR2 = mockR2Bucket(
			[
				{ key: "workspace/SOUL.md", size: 1024, uploaded: new Date("2026-03-24") },
				{ key: "workspace/README.md", size: 512, uploaded: new Date("2026-03-23") },
			],
			["workspace/memory/", "workspace/data/"],
		);

		const result = await workspaceLsTool.handler(
			{},
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		expect(parsed.path).toBe("/");
		expect(parsed.files).toHaveLength(2);
		expect(parsed.files[0].name).toBe("README.md");
		expect(parsed.files[1].name).toBe("SOUL.md");
		expect(parsed.files[1].size).toBe(1024);
		expect(parsed.files[1].modified).toBe("2026-03-24T00:00:00.000Z");
		expect(parsed.directories).toEqual(["data/", "memory/"]);

		// Verify R2.list called with correct prefix and delimiter
		expect(mockR2.list).toHaveBeenCalledWith({
			prefix: "workspace/",
			delimiter: "/",
		});
	});

	it("lists files in a subdirectory (path: 'memory/')", async () => {
		const mockR2 = mockR2Bucket(
			[
				{ key: "workspace/memory/context.json", size: 2048, uploaded: new Date("2026-03-24") },
				{ key: "workspace/memory/goals.md", size: 256, uploaded: new Date("2026-03-22") },
			],
			["workspace/memory/archive/"],
		);

		const result = await workspaceLsTool.handler(
			{ path: "memory/" },
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		expect(parsed.path).toBe("memory/");
		expect(parsed.files).toHaveLength(2);
		expect(parsed.files[0].name).toBe("memory/context.json");
		expect(parsed.files[1].name).toBe("memory/goals.md");
		expect(parsed.directories).toEqual(["memory/archive/"]);

		expect(mockR2.list).toHaveBeenCalledWith({
			prefix: "workspace/memory/",
			delimiter: "/",
		});
	});

	it("rejects path traversal (path: '../etc/')", async () => {
		const mockR2 = mockR2Bucket();

		const result = await workspaceLsTool.handler(
			{ path: "../etc/" },
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		expect(parsed.error).toBe("Path traversal not allowed");
		expect(result.isError).toBe(true);
		// R2 should NOT be called when path traversal is detected
		expect(mockR2.list).not.toHaveBeenCalled();
	});

	it("handles empty workspace (no objects returned)", async () => {
		const mockR2 = mockR2Bucket([], []);

		const result = await workspaceLsTool.handler(
			{},
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		expect(parsed.path).toBe("/");
		expect(parsed.files).toEqual([]);
		expect(parsed.directories).toEqual([]);
	});

	it("strips workspace/ prefix from results", async () => {
		const mockR2 = mockR2Bucket(
			[{ key: "workspace/notes/daily.md", size: 128, uploaded: new Date("2026-03-24") }],
			["workspace/notes/archive/"],
		);

		const result = await workspaceLsTool.handler(
			{ path: "notes/" },
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		// File names should NOT contain "workspace/" prefix
		expect(parsed.files[0].name).toBe("notes/daily.md");
		expect(parsed.files[0].name).not.toContain("workspace/");

		// Directory names should NOT contain "workspace/" prefix
		expect(parsed.directories[0]).toBe("notes/archive/");
		expect(parsed.directories[0]).not.toContain("workspace/");
	});

	it("rejects paths with invalid characters via Zod schema", async () => {
		const mockR2 = mockR2Bucket();

		// Characters like $, ;, `, space, etc. are not in the allowed regex
		await expect(
			workspaceLsTool.handler(
				{ path: "$(whoami)" },
				{
					R2_WORKSPACE: mockR2 as unknown as R2Bucket,
				},
			),
		).rejects.toThrow();

		await expect(
			workspaceLsTool.handler(
				{ path: "path with spaces" },
				{
					R2_WORKSPACE: mockR2 as unknown as R2Bucket,
				},
			),
		).rejects.toThrow();
	});

	it("sorts files alphabetically by name", async () => {
		const mockR2 = mockR2Bucket(
			[
				{ key: "workspace/zebra.md", size: 100, uploaded: new Date("2026-03-24") },
				{ key: "workspace/alpha.md", size: 200, uploaded: new Date("2026-03-24") },
				{ key: "workspace/middle.md", size: 300, uploaded: new Date("2026-03-24") },
			],
			[],
		);

		const result = await workspaceLsTool.handler(
			{},
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		expect(parsed.files.map((f: { name: string }) => f.name)).toEqual([
			"alpha.md",
			"middle.md",
			"zebra.md",
		]);
	});

	it("sorts directories alphabetically", async () => {
		const mockR2 = mockR2Bucket([], ["workspace/zeta/", "workspace/alpha/", "workspace/mu/"]);

		const result = await workspaceLsTool.handler(
			{},
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		expect(parsed.directories).toEqual(["alpha/", "mu/", "zeta/"]);
	});

	it("normalizes path with leading slash", async () => {
		const mockR2 = mockR2Bucket([], []);

		await workspaceLsTool.handler(
			{ path: "/docs/" },
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);

		// Leading slash should be stripped: workspace/ + docs/
		expect(mockR2.list).toHaveBeenCalledWith({
			prefix: "workspace/docs/",
			delimiter: "/",
		});
	});

	it("returns structured error when R2 list throws", async () => {
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const mockR2 = {
			list: vi.fn().mockRejectedValue(new Error("R2 service unavailable")),
		};

		const result = await workspaceLsTool.handler(
			{},
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		// Error message is sanitized — does not leak raw R2 SDK errors
		expect(parsed.error).toBe("Failed to list workspace: storage service error");
		expect(parsed.path).toBe("/");
		expect(result.isError).toBe(true);
		// Verify diagnostic logging occurs (the whole point of this error handling)
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining("[workspace_ls] R2 list failed"),
		);
		consoleSpy.mockRestore();
	});

	it("handles non-Error R2 rejection (e.g., string thrown)", async () => {
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const mockR2 = {
			list: vi.fn().mockRejectedValue("connection reset"),
		};

		const result = await workspaceLsTool.handler(
			{ path: "docs/" },
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		expect(parsed.error).toBe("Failed to list workspace: storage service error");
		expect(parsed.path).toBe("docs/");
		expect(result.isError).toBe(true);
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining("connection reset"),
		);
		consoleSpy.mockRestore();
	});

	it("returns error when R2_WORKSPACE binding is missing", async () => {
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await workspaceLsTool.handler(
			{},
			{
				R2_WORKSPACE: undefined as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		expect(parsed.error).toBe("Workspace storage is not configured");
		expect(parsed.path).toBe("/");
		expect(result.isError).toBe(true);
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining("R2_WORKSPACE binding is not configured"),
		);
		consoleSpy.mockRestore();
	});

	it("defaults path to empty string when not provided", async () => {
		const mockR2 = mockR2Bucket([], []);

		const result = await workspaceLsTool.handler(
			{},
			{
				R2_WORKSPACE: mockR2 as unknown as R2Bucket,
			},
		);
		const parsed = JSON.parse(result.content);

		expect(parsed.path).toBe("/");
		expect(mockR2.list).toHaveBeenCalledWith({
			prefix: "workspace/",
			delimiter: "/",
		});
	});
});
