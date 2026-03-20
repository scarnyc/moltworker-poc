import { describe, expect, it } from "vitest";
import { ALLOWED_CONTAINER_PATHS, isPathAllowed } from "../../src/security/path-whitelist";

describe("Path Whitelist (Invariant #12)", () => {
	it("allows paths within /root/.openclaw/", () => {
		expect(isPathAllowed("/root/.openclaw/config.json")).toBe(true);
	});

	it("allows paths within /root/skills/", () => {
		expect(isPathAllowed("/root/skills/daily-briefing/SKILL.md")).toBe(true);
	});

	it("allows paths within /root/.sessions/", () => {
		expect(isPathAllowed("/root/.sessions/current/prompt.md")).toBe(true);
	});

	it("allows paths within /tmp/", () => {
		expect(isPathAllowed("/tmp/workspace/output.txt")).toBe(true);
	});

	it("blocks paths outside allowed roots", () => {
		expect(isPathAllowed("/home/user/secrets")).toBe(false);
		expect(isPathAllowed("/etc/passwd")).toBe(false);
		expect(isPathAllowed("/var/log/syslog")).toBe(false);
	});

	it("blocks path traversal attempts (../../etc/passwd)", () => {
		expect(isPathAllowed("/root/.openclaw/../../etc/passwd")).toBe(false);
		expect(isPathAllowed("/root/skills/../../../etc/shadow")).toBe(false);
		expect(isPathAllowed("/tmp/../../etc/passwd")).toBe(false);
	});

	it("normalizes double slashes", () => {
		expect(isPathAllowed("/root//.openclaw//config")).toBe(true);
	});

	it("resolves relative path with dots", () => {
		// /root/.openclaw/./config normalizes to /root/.openclaw/config/
		expect(isPathAllowed("/root/.openclaw/./config")).toBe(true);
	});

	it("respects custom allowedRoots", () => {
		const customRoots = ["/custom/path/"];
		expect(isPathAllowed("/custom/path/file.txt", customRoots)).toBe(true);
		expect(isPathAllowed("/root/.openclaw/config", customRoots)).toBe(false);
	});

	it("ALLOWED_CONTAINER_PATHS has expected entries", () => {
		expect(ALLOWED_CONTAINER_PATHS).toContain("/root/.openclaw/");
		expect(ALLOWED_CONTAINER_PATHS).toContain("/root/skills/");
		expect(ALLOWED_CONTAINER_PATHS).toContain("/root/.sessions/");
		expect(ALLOWED_CONTAINER_PATHS).toContain("/tmp/");
		expect(ALLOWED_CONTAINER_PATHS).toHaveLength(4);
	});
});
