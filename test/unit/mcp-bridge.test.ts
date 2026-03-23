import { describe, expect, it } from "vitest";

/**
 * Tests for the MCP bridge's notification suppression logic.
 * The bridge is a Node.js script, so we test the core logic as a pure function.
 */

function isNotification(line: string): boolean {
	try {
		const parsed = JSON.parse(line);
		return parsed.id === undefined || parsed.id === null;
	} catch {
		return false;
	}
}

describe("MCP Bridge — notification detection", () => {
	it("identifies notification (no id field)", () => {
		const notification = JSON.stringify({
			jsonrpc: "2.0",
			method: "notifications/initialized",
		});
		expect(isNotification(notification)).toBe(true);
	});

	it("identifies notification (id is null)", () => {
		const notification = JSON.stringify({
			jsonrpc: "2.0",
			id: null,
			method: "notifications/cancelled",
		});
		expect(isNotification(notification)).toBe(true);
	});

	it("identifies request (has numeric id)", () => {
		const request = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		expect(isNotification(request)).toBe(false);
	});

	it("identifies request (has string id)", () => {
		const request = JSON.stringify({
			jsonrpc: "2.0",
			id: "abc-123",
			method: "initialize",
		});
		expect(isNotification(request)).toBe(false);
	});

	it("treats unparseable lines as non-notifications (safe default)", () => {
		expect(isNotification("not json")).toBe(false);
		expect(isNotification("")).toBe(false);
	});
});
