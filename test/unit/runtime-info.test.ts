import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerAllTools } from "../../src/tools/register-all";
import { TOOL_REGISTRY, listTools } from "../../src/tools/registry";
import { getRuntimeInfo } from "../../src/tools/runtime-info";

describe("get_runtime_info tool", () => {
	beforeEach(() => {
		TOOL_REGISTRY.clear();
		registerAllTools();
	});

	afterEach(() => {
		TOOL_REGISTRY.clear();
	});

	it("returns valid JSON with tools array", async () => {
		const result = await getRuntimeInfo({}, {});
		const parsed = JSON.parse(result.content);
		expect(parsed.tools).toBeDefined();
		expect(Array.isArray(parsed.tools)).toBe(true);
		expect(parsed.tools.length).toBeGreaterThan(0);
	});

	it("each tool has name, policy, and service fields", async () => {
		const result = await getRuntimeInfo({}, {});
		const parsed = JSON.parse(result.content);
		for (const tool of parsed.tools) {
			expect(tool.name).toBeDefined();
			expect(typeof tool.name).toBe("string");
			expect(tool.policy).toBeDefined();
			expect(["allow", "ask", "deny"]).toContain(tool.policy);
			expect(tool.service).toBeDefined();
			expect(typeof tool.service).toBe("string");
		}
	});

	it("tool count matches registered tools", async () => {
		const result = await getRuntimeInfo({}, {});
		const parsed = JSON.parse(result.content);
		const registeredTools = listTools();
		expect(parsed.tools.length).toBe(registeredTools.length);
		expect(parsed.runtime.toolCount).toBe(registeredTools.length);
	});

	it("policy tiers correctly reflected — search_jira=allow, create_jira_issue=ask", async () => {
		const result = await getRuntimeInfo({}, {});
		const parsed = JSON.parse(result.content);
		const searchJira = parsed.tools.find((t: { name: string }) => t.name === "search_jira");
		expect(searchJira).toBeDefined();
		expect(searchJira.policy).toBe("allow");

		const createJira = parsed.tools.find((t: { name: string }) => t.name === "create_jira_issue");
		expect(createJira).toBeDefined();
		expect(createJira.policy).toBe("ask");
	});

	it("runtime version present", async () => {
		const result = await getRuntimeInfo({}, {});
		const parsed = JSON.parse(result.content);
		expect(parsed.runtime).toBeDefined();
		expect(parsed.runtime.version).toBe("wave-15");
		expect(parsed.runtime.worker).toBe("moltworker");
	});

	it("empty input schema works — no args needed", async () => {
		// Calling with empty object should work without errors
		const result = await getRuntimeInfo({}, {});
		expect(result.content).toBeDefined();
		expect(typeof result.content).toBe("string");
		// Verify it parses
		expect(() => JSON.parse(result.content)).not.toThrow();
	});

	it("get_runtime_info itself appears in the tools list", async () => {
		const result = await getRuntimeInfo({}, {});
		const parsed = JSON.parse(result.content);
		const self = parsed.tools.find((t: { name: string }) => t.name === "get_runtime_info");
		expect(self).toBeDefined();
		expect(self.policy).toBe("allow");
		expect(self.service).toBe("runtime");
	});
});
