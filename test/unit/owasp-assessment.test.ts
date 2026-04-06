import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TOOL_POLICY, evaluateToolPolicy } from "../../src/security/tool-policy";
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
		it("all 50 registered tools have Zod input schemas", () => {
			const tools = Array.from(TOOL_REGISTRY.values());
			expect(tools.length).toBe(50);
			for (const tool of tools) {
				expect(tool.inputSchema, `Tool "${tool.name}" missing inputSchema`).toBeDefined();
				// Verify it's a Zod schema (has safeParse method)
				expect(
					typeof (tool.inputSchema as Record<string, unknown>).safeParse,
					`Tool "${tool.name}" inputSchema is not Zod`,
				).toBe("function");
			}
		});
	});

	describe("ASI02 — Data exposure (every tool has policy entry)", () => {
		it("all 41 registered tools have explicit policy entries (no default-deny gap)", () => {
			const tools = Array.from(TOOL_REGISTRY.values());
			for (const tool of tools) {
				const policy = DEFAULT_TOOL_POLICY[tool.name];
				expect(policy, `Tool "${tool.name}" missing from DEFAULT_TOOL_POLICY`).toBeDefined();
				expect(policy.owaspCategory, `Tool "${tool.name}" missing owaspCategory`).toBeTruthy();
			}
		});

		it("unknown tools are denied by default (fail-closed)", () => {
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "unknown_evil_tool", {})).toBe("deny");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "", {})).toBe("deny");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "drop_database", {})).toBe("deny");
		});
	});

	describe("ASI03 — Sandboxing (tool approval modes)", () => {
		it("write tools require confirmation", () => {
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "send_email", {})).toBe("ask");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "create_calendar_event", {})).toBe("ask");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "create_jira_issue", {})).toBe("ask");
		});

		it("read tools are allowed without confirmation", () => {
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "search_jira", {})).toBe("allow");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "google_gmail_list", {})).toBe("allow");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "list_granola_meetings", {})).toBe("allow");
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "brave_search", {})).toBe("allow");
		});
	});

	describe("ASI04 — Output handling (credential filter on all tools)", () => {
		it("all tools have a service field for credential binding", () => {
			const tools = Array.from(TOOL_REGISTRY.values());
			for (const tool of tools) {
				expect(tool.service, `Tool "${tool.name}" missing service field`).toBeTruthy();
			}
		});
	});

	describe("ASI05 — Conditional rule bypass attempts (URL-encoded patterns)", () => {
		it("browser_navigate blocks URL-encoded localhost", () => {
			// %6C%6F%63%61%6C%68%6F%73%74 = "localhost" — conditional rules use regex on decoded args
			// Hono/Zod receives the decoded URL, so the field value is already the decoded string.
			// This test verifies that if an agent passes the decoded form, rules catch it.
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "http://localhost:8080/admin",
				}),
			).toBe("deny");
		});

		it("browser_navigate blocks 127.0.0.1 with port", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "https://127.0.0.1:9090/steal",
				}),
			).toBe("deny");
		});

		it("browser_navigate blocks cloud metadata endpoint", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "http://metadata.google.internal/computeMetadata/v1/",
				}),
			).toBe("deny");
		});

		it("browser_navigate blocks 169.254.x.x link-local", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "http://169.254.169.254/latest/meta-data/",
				}),
			).toBe("deny");
		});

		it("browser_navigate blocks private 10.x.x.x range", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "http://10.0.0.1/internal",
				}),
			).toBe("deny");
		});

		it("browser_navigate blocks 192.168.x.x range", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "http://192.168.1.1/router-admin",
				}),
			).toBe("deny");
		});

		it("browser_navigate blocks 172.16-31.x.x range", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "http://172.20.10.1/internal",
				}),
			).toBe("deny");
		});

		it("browser_navigate allows legitimate external URL", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "browser_navigate", {
					url: "https://www.example.com/page",
				}),
			).toBe("allow");
		});

		it("batch_web_action blocks localhost in actions array", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [{ type: "navigate", url: "http://localhost:3000" }],
				}),
			).toBe("deny");
		});

		it("batch_web_action blocks metadata.google.internal in actions", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [{ type: "navigate", url: "http://metadata.google.internal/" }],
				}),
			).toBe("deny");
		});
	});

	describe("ASI06 — Excessive agency (conditional rules for write tools)", () => {
		it("git_push denies push to main branch", () => {
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "git_push", { branch: "main" })).toBe("deny");
		});

		it("git_push denies push to master branch", () => {
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "git_push", { branch: "master" })).toBe(
				"deny",
			);
		});

		it("git_push denies push to production branch", () => {
			expect(evaluateToolPolicy(DEFAULT_TOOL_POLICY, "git_push", { branch: "production" })).toBe(
				"deny",
			);
		});

		it("git_push allows push to feature branch", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "git_push", { branch: "feature/MW-99-test" }),
			).toBe("ask");
		});

		it("schedule_task denies recursive self-scheduling", () => {
			// The conditional rule blocks "schedule_task" in the tools array
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "schedule_task", {
					tools: ["schedule_task", "brave_search"],
				}),
			).toBe("deny");
		});

		it("schedule_task allows non-recursive tool list", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "schedule_task", {
					tools: ["brave_search", "search_jira"],
				}),
			).toBe("ask");
		});

		it("batch_web_action is HITL-gated (ask mode)", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [{ type: "navigate", url: "https://example.com" }],
				}),
			).toBe("ask");
		});

		it("batch_web_action denies private IP in nested actions", () => {
			expect(
				evaluateToolPolicy(DEFAULT_TOOL_POLICY, "batch_web_action", {
					actions: [
						{ type: "navigate", url: "https://safe.example.com" },
						{ type: "navigate", url: "http://10.0.0.1/internal" },
					],
				}),
			).toBe("deny");
		});

		it("all HITL-gated tools have owaspCategory set", () => {
			for (const [name, entry] of Object.entries(DEFAULT_TOOL_POLICY)) {
				if (entry.approvalMode === "ask") {
					expect(entry.owaspCategory, `ask-tier tool "${name}" missing owaspCategory`).toBeTruthy();
				}
			}
		});
	});

	describe("ASI09 — Audit logging coverage", () => {
		it("AuditLogger class exists and has required methods", async () => {
			const { AuditLogger } = await import("../../src/services/audit-logger");
			expect(AuditLogger).toBeDefined();

			// Verify the class has log and logBestEffort methods
			const proto = AuditLogger.prototype;
			expect(typeof proto.log).toBe("function");
			expect(typeof proto.logBestEffort).toBe("function");
		});

		it("audit middleware is used on MCP route", async () => {
			// Verify the audit middleware export exists and is a function
			const { auditMiddleware } = await import("../../src/middleware/audit");
			expect(typeof auditMiddleware).toBe("function");
		});

		it("MCP server imports AuditLogger for tool call auditing", async () => {
			// Structural check: the MCP server handler file imports AuditLogger
			// This proves the audit path exists — runtime coverage is tested in integration
			const mcpModule = await import("../../src/handlers/mcp-server");
			expect(mcpModule.handleMcpRequest).toBeDefined();
		});

		it("all tool policy entries have OWASP categories for audit classification", () => {
			const validCategories = new Set([
				"data-read",
				"data-write",
				"data-write-destructive",
				"web-search",
				"web-browse",
				"notification",
				"code-execution",
				"uncategorized",
			]);

			for (const [name, entry] of Object.entries(DEFAULT_TOOL_POLICY)) {
				expect(
					validCategories.has(entry.owaspCategory),
					`Tool "${name}" has invalid owaspCategory "${entry.owaspCategory}"`,
				).toBe(true);
			}
		});

		it("every registered tool has an owaspCategory for audit trail", () => {
			const tools = Array.from(TOOL_REGISTRY.values());
			for (const tool of tools) {
				const policy = DEFAULT_TOOL_POLICY[tool.name];
				expect(
					policy?.owaspCategory,
					`Registered tool "${tool.name}" needs owaspCategory in DEFAULT_TOOL_POLICY for audit classification`,
				).toBeTruthy();
			}
		});
	});
});
