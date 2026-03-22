import { describe, expect, it } from "vitest";
import { checkRegexSafety } from "../../src/security/regex-safety";

describe("checkRegexSafety", () => {
	it("flags pattern exceeding 200 chars as unsafe", () => {
		const longPattern = "a".repeat(201);
		const result = checkRegexSafety(longPattern);
		expect(result).not.toBeNull();
		expect(result).toContain("200 character");
	});

	it("flags (a+)+ as unsafe — nested quantifiers", () => {
		const result = checkRegexSafety("(a+)+");
		expect(result).not.toBeNull();
		expect(result).toContain("nested quantifiers");
	});

	it("flags (a*)* as unsafe — nested quantifiers", () => {
		const result = checkRegexSafety("(a*)*");
		expect(result).not.toBeNull();
		expect(result).toContain("nested quantifiers");
	});

	it("returns null for safe pattern ^[a-z]+$", () => {
		const result = checkRegexSafety("^[a-z]+$");
		expect(result).toBeNull();
	});

	it("returns null for pattern exactly 200 chars (boundary)", () => {
		const boundaryPattern = "a".repeat(200);
		const result = checkRegexSafety(boundaryPattern);
		expect(result).toBeNull();
	});
});
