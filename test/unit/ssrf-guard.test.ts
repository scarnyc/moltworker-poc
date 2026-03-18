import { describe, expect, it } from "vitest";
import { validateEgressDestination } from "../../src/security/ssrf-guard";

describe("SSRF Guard", () => {
	it("should allow valid HTTPS URLs", () => {
		expect(() =>
			validateEgressDestination(new URL("https://api.telegram.org/bot123/sendMessage")),
		).not.toThrow();
		expect(() =>
			validateEgressDestination(new URL("https://mycompany.atlassian.net/rest/api/3/search")),
		).not.toThrow();
		expect(() =>
			validateEgressDestination(new URL("https://www.googleapis.com/calendar/v3/events")),
		).not.toThrow();
	});

	it("should block HTTP (non-TLS)", () => {
		expect(() =>
			validateEgressDestination(new URL("http://api.telegram.org/bot123/sendMessage")),
		).toThrow("HTTPS");
	});

	it("should block localhost", () => {
		expect(() => validateEgressDestination(new URL("https://localhost/secret"))).toThrow();
		expect(() => validateEgressDestination(new URL("https://127.0.0.1/secret"))).toThrow();
	});

	it("should block private IP ranges", () => {
		expect(() => validateEgressDestination(new URL("https://10.0.0.1/api"))).toThrow();
		expect(() => validateEgressDestination(new URL("https://172.16.0.1/api"))).toThrow();
		expect(() => validateEgressDestination(new URL("https://192.168.1.1/api"))).toThrow();
	});

	it("should block metadata endpoints", () => {
		expect(() =>
			validateEgressDestination(new URL("https://169.254.169.254/latest/meta-data/")),
		).toThrow();
		expect(() =>
			validateEgressDestination(new URL("https://metadata.google.internal/computeMetadata/v1/")),
		).toThrow();
	});

	it("should block 0.0.0.0", () => {
		expect(() => validateEgressDestination(new URL("https://0.0.0.0/api"))).toThrow();
	});

	it("should block IPv6 loopback", () => {
		expect(() => validateEgressDestination(new URL("https://[::1]/api"))).toThrow();
	});

	it("should block 172.31.x.x (upper boundary of private range)", () => {
		expect(() => validateEgressDestination(new URL("https://172.31.255.255/api"))).toThrow();
	});

	it("should allow 172.32.0.1 (just outside private range)", () => {
		expect(() => validateEgressDestination(new URL("https://172.32.0.1/api"))).not.toThrow();
	});

	it("should allow 172.15.0.1 (just below private range)", () => {
		expect(() => validateEgressDestination(new URL("https://172.15.0.1/api"))).not.toThrow();
	});

	it("should block decimal-encoded localhost (2130706433)", () => {
		// 2130706433 = 127.0.0.1 in decimal
		expect(() => validateEgressDestination(new URL("https://2130706433/api"))).toThrow();
	});

	it("should block IPv6 private addresses", () => {
		expect(() => validateEgressDestination(new URL("https://[fc00::1]/api"))).toThrow();
		expect(() => validateEgressDestination(new URL("https://[fe80::1]/api"))).toThrow();
	});

	it("should block AWS ECS metadata endpoint", () => {
		expect(() => validateEgressDestination(new URL("https://169.254.170.2/api"))).toThrow();
	});
});
