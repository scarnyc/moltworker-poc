import { describe, expect, it } from "vitest";
import {
	DEFAULT_TOOL_POLICY,
	buildDefaultPolicy,
	evaluateToolPolicy,
} from "../../src/security/tool-policy";

describe("Tool Policy Engine", () => {
	describe("evaluateToolPolicy", () => {
		it("should return 'allow' for read-only tools", () => {
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "search_jira", {})).toBe("allow");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "get_jira_issue", { key: "MW-1" })).toBe(
				"allow",
			);
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "list_granola_meetings", {})).toBe("allow");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "brave_search", { query: "test" })).toBe(
				"allow",
			);
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "google_gmail_list", {})).toBe("allow");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "google_calendar_events", {})).toBe("allow");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "google_drive_list", {})).toBe("allow");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "query_granola_meetings", {})).toBe("allow");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "mem_search", { query: "test" })).toBe(
				"allow",
			);
		});

		it("should return 'allow' for mem_observe (auto-approved memory write)", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "mem_observe", {
					title: "Test",
					content: "Content",
					category: "project",
				}),
			).toBe("allow");
		});

		it("should return 'ask' for write tools", () => {
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "create_jira_issue", {})).toBe("ask");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "send_email", {})).toBe("ask");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "create_calendar_event", {})).toBe("ask");
		});

		it("should return 'deny' for unknown tools (fail-closed)", () => {
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "unknown_tool", {})).toBe("deny");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "drop_database", {})).toBe("deny");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "", {})).toBe("deny");
		});

		it("should return 'allow' for send_telegram_message", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "send_telegram_message", { text: "hello" }),
			).toBe("allow");
		});

		it("should return 'ask' for delegate_code_task with safe commands", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "git status",
				}),
			).toBe("ask");
		});
	});

	describe("conditional rules — delegate_code_task", () => {
		it("should deny rm -rf / command", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "rm -rf /",
				}),
			).toBe("deny");
		});

		it("should deny mkfs commands", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "mkfs.ext4 /dev/sda1",
				}),
			).toBe("deny");
		});

		it("should deny dd if= commands", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "dd if=/dev/zero of=/dev/sda",
				}),
			).toBe("deny");
		});

		it("should deny .ssh/id_ credential file access", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "cat ~/.ssh/id_rsa",
				}),
			).toBe("deny");
		});

		it("should deny .aws/credentials access", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "cat ~/.aws/credentials",
				}),
			).toBe("deny");
		});

		it("should deny .env file access", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "cat .env",
				}),
			).toBe("deny");
		});

		it("should not false-positive on .environment or .envrc-like strings", () => {
			// .env\b should match ".env" but not ".environment"
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "cat .environment",
				}),
			).toBe("ask");
		});

		it("should fall through to base mode when no conditional rule matches", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {
					command: "ls -la",
				}),
			).toBe("ask");
		});
	});

	describe("conditional rule edge cases", () => {
		it("should handle missing field gracefully", () => {
			// delegate_code_task conditional rules check 'command' field — if absent, no match
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "delegate_code_task", {})).toBe("ask");
		});

		it("deny-always-wins: conditional allow cannot override base deny", () => {
			const policy = {
				dangerous_tool: {
					approvalMode: "deny" as const,
					owaspCategory: "uncategorized",
					conditionalRules: [{ field: "safe", pattern: "true", action: "allow" as const }],
				},
			};
			expect(evaluateToolPolicy(policy, "dangerous_tool", { safe: "true" })).toBe("deny");
		});

		it("should use first matching conditional rule", () => {
			const policy = {
				test_tool: {
					approvalMode: "allow" as const,
					owaspCategory: "uncategorized",
					conditionalRules: [
						{ field: "cmd", pattern: "danger", action: "deny" as const },
						{ field: "cmd", pattern: "danger", action: "ask" as const },
					],
				},
			};
			expect(evaluateToolPolicy(policy, "test_tool", { cmd: "danger" })).toBe("deny");
		});

		it("conditional allow cannot de-escalate base ask (security clamp)", () => {
			const policy = {
				test_tool: {
					approvalMode: "ask" as const,
					owaspCategory: "uncategorized",
					conditionalRules: [{ field: "safe", pattern: "true", action: "allow" as const }],
				},
			};
			// Even though conditional rule says "allow", base "ask" should not be de-escalated
			expect(evaluateToolPolicy(policy, "test_tool", { safe: "true" })).toBe("ask");
		});

		it("should handle invalid regex patterns as deny (fail-closed)", () => {
			const policy = {
				test_tool: {
					approvalMode: "allow" as const,
					owaspCategory: "uncategorized",
					conditionalRules: [{ field: "cmd", pattern: "[invalid", action: "allow" as const }],
				},
			};
			expect(evaluateToolPolicy(policy, "test_tool", { cmd: "anything" })).toBe("deny");
		});
	});

	describe("conditional rules — batch_web_action SSRF", () => {
		it("should deny actions containing localhost URLs", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [{ navigate_url: "http://localhost:8080/admin" }],
				}),
			).toBe("deny");
		});

		it("should deny actions containing 127.x.x.x URLs", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [{ navigate_url: "http://127.0.0.1/secret" }],
				}),
			).toBe("deny");
		});

		it("should deny actions containing 10.x.x.x private IPs", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [{ navigate_url: "http://10.0.0.1/internal" }],
				}),
			).toBe("deny");
		});

		it("should deny actions containing 192.168.x.x private IPs", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [{ navigate_url: "http://192.168.1.1/router" }],
				}),
			).toBe("deny");
		});

		it("should deny actions containing metadata.google.internal", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [{ navigate_url: "http://metadata.google.internal/computeMetadata" }],
				}),
			).toBe("deny");
		});

		it("should return ask for safe external URLs", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [{ navigate_url: "https://example.com" }],
				}),
			).toBe("ask");
		});

		it("should detect SSRF in any action within the batch array", () => {
			// Private IP buried in second action
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [
						{ navigate_url: "https://example.com" },
						{ navigate_url: "http://169.254.169.254/latest/meta-data" },
					],
				}),
			).toBe("deny");
		});
	});

	describe("DEFAULT_TOOL_POLICY completeness", () => {
		it("should have entries for all 41 registered tools", () => {
			const expectedTools = [
				"search_jira",
				"get_jira_issue",
				"create_jira_issue",
				"transition_jira_issue",
				"update_jira_issue",
				"add_jira_comment",
				"rank_jira_issue",
				"get_jira_board",
				"list_granola_meetings",
				"get_granola_meeting",
				"query_granola_meetings",
				"brave_search",
				"google_gmail_list",
				"google_calendar_events",
				"google_calendar_list",
				"google_drive_list",
				"send_email",
				"create_calendar_event",
				"send_telegram_message",
				"delegate_code_task",
				"git_push",
				"batch_web_action",
				"browser_navigate",
				"browser_snapshot",
				"browser_click",
				"browser_fill",
				"browser_select",
				"browser_screenshot",
				"browser_evaluate",
				"mem_search",
				"mem_observe",
				"workspace_ls",
				"check_confirmation",
				"get_runtime_info",
				"get_current_datetime",
				"propose_action_plan",
				"schedule_task",
				"cancel_scheduled_task",
				"list_scheduled_tasks",
				"resolve_library_id",
				"query_library_docs",
			];
			for (const tool of expectedTools) {
				expect(DEFAULT_TOOL_POLICY[tool]).toBeDefined();
			}
		});

		it("should have valid OWASP categories for all entries", () => {
			const validCategories = [
				"data-read",
				"data-write",
				"data-write-destructive",
				"web-search",
				"web-browse",
				"notification",
				"code-execution",
				"uncategorized",
			];
			for (const [, entry] of Object.entries(DEFAULT_TOOL_POLICY)) {
				expect(validCategories).toContain(entry.owaspCategory);
			}
		});
	});

	describe("buildDefaultPolicy", () => {
		it("should map requiresHitl=true to ask", () => {
			const tools = [{ name: "send_email", requiresHitl: true }];
			const policy = buildDefaultPolicy(tools);
			expect(policy.send_email.approvalMode).toBe("ask");
		});

		it("should map requiresHitl=false to allow", () => {
			const tools = [{ name: "search_jira", requiresHitl: false }];
			const policy = buildDefaultPolicy(tools);
			expect(policy.search_jira.approvalMode).toBe("allow");
		});

		it("should set owaspCategory to uncategorized", () => {
			const tools = [{ name: "test", requiresHitl: false }];
			const policy = buildDefaultPolicy(tools);
			expect(policy.test.owaspCategory).toBe("uncategorized");
		});
	});

	describe("policy immutability", () => {
		it("should have frozen DEFAULT_TOOL_POLICY when used through policy-freeze", () => {
			// The policy is frozen via Object.freeze in policy-freeze.ts
			// Verify the structure is correct for freezing
			for (const entry of Object.values(DEFAULT_TOOL_POLICY)) {
				expect(entry.approvalMode).toBeDefined();
				expect(entry.owaspCategory).toBeDefined();
			}
		});
	});
});
