import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_TOOL_POLICY,
	evaluateToolPolicy,
} from "../../src/security/tool-policy";
import { registerAllTools } from "../../src/tools/register-all";
import { TOOL_REGISTRY } from "../../src/tools/registry";

describe("OWASP Agentic Security Assessment", () => {
	beforeEach(() => {
		TOOL_REGISTRY.clear();
		registerAllTools();
	});

	afterEach(() => {
		TOOL_REGISTRY.clear();
	});

	describe("ASI01 — Input validation (every tool has Zod schema)", () => {
		it("all 22 registered tools have Zod input schemas", () => {
			const tools = Array.from(TOOL_REGISTRY.values());
			expect(tools.length).toBe(22);
			for (const tool of tools) {
				expect(
					tool.inputSchema,
					`Tool "${tool.name}" missing inputSchema`,
				).toBeDefined();
				// Verify it's a Zod schema (has safeParse method)
				expect(
					typeof (tool.inputSchema as Record<string, unknown>).safeParse,
					`Tool "${tool.name}" inputSchema is not Zod`,
				).toBe("function");
			}
		});
	});

	describe("ASI02 — Data exposure (every tool has policy entry)", () => {
		it("all 22 registered tools have explicit policy entries (no default-deny gap)", () => {
			const tools = Array.from(TOOL_REGISTRY.values());
			for (const tool of tools) {
				const policy = DEFAULT_TOOL_POLICY[tool.name];
				expect(
					policy,
					`Tool "${tool.name}" missing from DEFAULT_TOOL_POLICY`,
				).toBeDefined();
				expect(
					policy.owaspCategory,
					`Tool "${tool.name}" missing owaspCategory`,
				).toBeTruthy();
			}
		});

		it("unknown tools are denied by default (fail-closed)", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "unknown_evil_tool", {}),
			).toBe("deny");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "", {})).toBe("deny");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "drop_database", {}),
			).toBe("deny");
		});
	});

	describe("ASI03 — Sandboxing (tool approval modes)", () => {
		it("destructive tools are denied", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delete_task", {}),
			).toBe("deny");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "google_keep_delete", {}),
			).toBe("deny");
		});

		it("write tools require confirmation", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "send_email", {}),
			).toBe("ask");
			expect(
				evaluateToolPolicy(
					DEFAULT_TOOL_POLICY,
					"create_calendar_event",
					{},
				),
			).toBe("ask");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "create_jira_issue", {}),
			).toBe("ask");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "create_task", {}),
			).toBe("ask");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "update_task", {}),
			).toBe("ask");
		});

		it("read tools are allowed without confirmation", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "search_jira", {}),
			).toBe("allow");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "google_gmail_list", {}),
			).toBe("allow");
			expect(
				evaluateToolPolicy(
					DEFAULT_TOOL_POLICY,
					"list_granola_meetings",
					{},
				),
			).toBe("allow");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "brave_search", {}),
			).toBe("allow");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "list_tasks", {}),
			).toBe("allow");
		});
	});

	describe("ASI04 — Output handling (credential filter on all tools)", () => {
		it("all tools have a service field for credential binding", () => {
			const tools = Array.from(TOOL_REGISTRY.values());
			for (const tool of tools) {
				expect(
					tool.service,
					`Tool "${tool.name}" missing service field`,
				).toBeTruthy();
			}
		});
	});

	describe("ASI06 — Excessive agency (conditional rules)", () => {
		it("delegate_code_task blocks destructive commands", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "rm -rf /",
				}),
			).toBe("deny");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "mkfs.ext4 /dev/sda",
				}),
			).toBe("deny");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "dd if=/dev/zero of=/dev/sda",
				}),
			).toBe("deny");
		});

		it("delegate_code_task blocks credential file access", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "cat .ssh/id_rsa",
				}),
			).toBe("deny");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "cat .aws/credentials",
				}),
			).toBe("deny");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "cat .env",
				}),
			).toBe("deny");
		});

		it("delegate_code_task blocks path traversal", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "cat ../../etc/passwd",
				}),
			).toBe("deny");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "ls ../../../",
				}),
			).toBe("deny");
		});

		it("delegate_code_task allows safe commands", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "git status",
				}),
			).toBe("ask");
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "python script.py",
				}),
			).toBe("ask");
		});
	});
});
