import { describe, expect, it } from "vitest";
import {
	DEFAULT_MEMORY_CAPS,
	validateMemoryWrite,
	validateSessionSize,
} from "../../src/security/memory-caps";

describe("Memory Caps (Invariant #4)", () => {
	describe("validateMemoryWrite", () => {
		it("allows data within entry limit", () => {
			const result = validateMemoryWrite("hello world");
			expect(result.allowed).toBe(true);
			expect(result.reason).toBeUndefined();
		});

		it("blocks data exceeding entry limit", () => {
			const oversized = "x".repeat(DEFAULT_MEMORY_CAPS.maxEntryBytes + 1);
			const result = validateMemoryWrite(oversized);
			expect(result.allowed).toBe(false);
			expect(result.reason).toContain("exceeds maximum");
		});

		it("allows empty data", () => {
			const result = validateMemoryWrite("");
			expect(result.allowed).toBe(true);
		});

		it("handles ArrayBuffer input", () => {
			const buffer = new ArrayBuffer(100);
			const result = validateMemoryWrite(buffer);
			expect(result.allowed).toBe(true);
		});

		it("blocks oversized ArrayBuffer", () => {
			const buffer = new ArrayBuffer(DEFAULT_MEMORY_CAPS.maxEntryBytes + 1);
			const result = validateMemoryWrite(buffer);
			expect(result.allowed).toBe(false);
		});

		it("respects custom caps", () => {
			const customCaps = { maxEntryBytes: 10, maxSessionBytes: 100 };
			const result = validateMemoryWrite("twelve chars", customCaps);
			expect(result.allowed).toBe(false);
			expect(result.reason).toContain("exceeds maximum 10 bytes");
		});
	});

	describe("validateSessionSize", () => {
		it("allows when total is within session limit", () => {
			const result = validateSessionSize(1000, 500);
			expect(result.allowed).toBe(true);
		});

		it("blocks when total exceeds session limit", () => {
			const result = validateSessionSize(DEFAULT_MEMORY_CAPS.maxSessionBytes - 100, 200);
			expect(result.allowed).toBe(false);
			expect(result.reason).toContain("would exceed maximum");
		});

		it("allows zero new bytes", () => {
			const result = validateSessionSize(5_000_000, 0);
			expect(result.allowed).toBe(true);
		});

		it("respects custom session caps", () => {
			const customCaps = { maxEntryBytes: 100, maxSessionBytes: 500 };
			const result = validateSessionSize(400, 200, customCaps);
			expect(result.allowed).toBe(false);
		});
	});
});
