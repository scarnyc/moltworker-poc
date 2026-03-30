import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { handleMcpRequest } from "../../src/handlers/mcp-server";
import { DEFAULT_TOOL_POLICY } from "../../src/security/tool-policy";
import type { ActionReceipt, ToolResult } from "../../src/tools/registry";
import { TOOL_REGISTRY, registerTool } from "../../src/tools/registry";
import type { Env, PolicyConfig } from "../../src/types";

// Mock credential filter — passthrough by default
vi.mock("../../src/security/credential-filter", () => ({
	filterCredentials: vi.fn((text: string) => text),
}));

vi.mock("../../src/security/confirmation-gate", () => ({
	requestConfirmation: vi.fn().mockResolvedValue({
		status: "pending",
		confirmationId: "conf-test-001",
	}),
	pollConfirmation: vi.fn().mockResolvedValue({
		status: "pending",
	}),
}));

import { filterCredentials } from "../../src/security/credential-filter";

// Mock D1 DB
const mockDbRun = vi.fn().mockResolvedValue({});
const mockDbFirst = vi.fn().mockResolvedValue(null);
const mockDbAll = vi.fn().mockResolvedValue({ results: [] });
const mockDbPrepare = vi.fn();

const testEnv = {
	SANDBOX_AUTH_TOKEN: "valid-sandbox-token",
	DB: { prepare: mockDbPrepare },
	TELEGRAM_BOT_TOKEN: "123:test",
	TELEGRAM_CHAT_ID: "456",
} as unknown as Env;

// Tool schemas
const echoToolSchema = z.object({ message: z.string() });
const echoHandler = vi.fn<(args: unknown, env: unknown) => Promise<ToolResult>>();

// Audit logger mock with both log and logBestEffort
const mockAuditLogger = {
	log: vi.fn().mockResolvedValue(undefined),
	logBestEffort: vi.fn().mockResolvedValue(undefined),
};

function createTestApp() {
	const app = new Hono<{ Bindings: Env }>();
	app.use("*", async (c, next) => {
		const testPolicy: PolicyConfig = {
			networkPolicy: { allowedDomains: [], deniedDomains: [], deniedPatterns: [] },
			confirmationPolicy: { alwaysConfirm: [], neverConfirm: [] },
			credentialBindings: [],
			blockedCategories: [],
			toolPolicy: {
				...DEFAULT_TOOL_POLICY,
				echo: { approvalMode: "allow", owaspCategory: "uncategorized" },
			},
			injectionSensitivity: "balanced",
		};
		c.set("policy" as never, testPolicy);
		c.set("auditLogger" as never, mockAuditLogger);
		await next();
	});
	app.post("/api/mcp", handleMcpRequest);
	return app;
}

function mcpRequest(method: string, params?: Record<string, unknown>): Request {
	return new Request("http://localhost/api/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer valid-sandbox-token",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params,
		}),
	});
}

describe("ActionReceipt — ToolResult receipt field", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		TOOL_REGISTRY.clear();

		registerTool({
			name: "echo",
			description: "Echo tool for testing",
			inputSchema: echoToolSchema,
			handler: echoHandler,
			requiresHitl: false,
			service: "test",
		});

		(filterCredentials as ReturnType<typeof vi.fn>).mockImplementation((text: string) => text);

		// Default: no receipt
		echoHandler.mockImplementation(async (args: unknown) => ({
			content: `echo: ${(args as { message: string }).message}`,
		}));

		mockDbRun.mockResolvedValue({});
		mockDbFirst.mockResolvedValue(null);
		mockDbAll.mockResolvedValue({ results: [] });
		mockDbPrepare.mockImplementation((sql: string) => ({
			bind: (..._args: unknown[]) => ({
				run: mockDbRun,
				first: sql.includes("SELECT status, created_at FROM pending_confirmations")
					? vi.fn().mockResolvedValue({
							status: "pending",
							created_at: new Date().toISOString(),
						})
					: mockDbFirst,
				all: mockDbAll,
			}),
		}));
		mockAuditLogger.log.mockResolvedValue(undefined);
		mockAuditLogger.logBestEffort.mockResolvedValue(undefined);
	});

	it("backward compatible — missing receipt leaves content unchanged", async () => {
		echoHandler.mockResolvedValueOnce({ content: "no receipt here" });

		const app = createTestApp();
		const res = await app.request(
			mcpRequest("tools/call", { name: "echo", arguments: { message: "test" } }),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			result: { content: Array<{ type: string; text: string }> };
		};
		const text = json.result.content[0].text;
		expect(text).toContain("no receipt here");
		expect(text).not.toContain("[Receipt:");
	});

	it("appends receipt summary to content string when receipt present", async () => {
		echoHandler.mockResolvedValueOnce({
			content: "created issue",
			receipt: {
				action: "created",
				resourceId: "MOL-67",
				resourceUrl: "https://jira.example.com/MOL-67",
				verified: true,
				verificationNote: "board placement confirmed",
			},
		});

		const app = createTestApp();
		const res = await app.request(
			mcpRequest("tools/call", { name: "echo", arguments: { message: "test" } }),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			result: { content: Array<{ type: string; text: string }> };
		};
		const text = json.result.content[0].text;
		expect(text).toContain(
			"[Receipt: created MOL-67 | verified: true | note: board placement confirmed]",
		);
	});

	it("receipt with only required fields (action + verified)", async () => {
		echoHandler.mockResolvedValueOnce({
			content: "ranked results",
			receipt: {
				action: "ranked",
				verified: false,
			},
		});

		const app = createTestApp();
		const res = await app.request(
			mcpRequest("tools/call", { name: "echo", arguments: { message: "test" } }),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			result: { content: Array<{ type: string; text: string }> };
		};
		const text = json.result.content[0].text;
		expect(text).toContain("[Receipt: ranked | verified: false]");
		// Should NOT contain resourceId or note placeholders
		expect(text).not.toContain("undefined");
		expect(text).not.toContain("| note:");
	});

	it("receipt with all fields populates full summary", async () => {
		const fullReceipt: ActionReceipt = {
			action: "transitioned",
			resourceId: "MOL-42",
			resourceUrl: "https://jira.example.com/MOL-42",
			verified: true,
			verificationNote: "status now In Progress",
		};
		echoHandler.mockResolvedValueOnce({
			content: "transition done",
			receipt: fullReceipt,
		});

		const app = createTestApp();
		const res = await app.request(
			mcpRequest("tools/call", { name: "echo", arguments: { message: "test" } }),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			result: { content: Array<{ type: string; text: string }> };
		};
		const text = json.result.content[0].text;
		expect(text).toContain(
			"[Receipt: transitioned MOL-42 | verified: true | note: status now In Progress]",
		);
	});

	it("receipt is included in audit log details", async () => {
		const receipt: ActionReceipt = {
			action: "sent",
			resourceId: "msg-12345",
			verified: true,
		};
		echoHandler.mockResolvedValueOnce({
			content: "message sent",
			receipt,
		});

		const app = createTestApp();
		await app.request(
			mcpRequest("tools/call", { name: "echo", arguments: { message: "test" } }),
			undefined,
			testEnv,
		);

		// Receipt should be audited via logBestEffort
		expect(mockAuditLogger.logBestEffort).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "tool_result_receipt",
				details: expect.stringContaining('"action":"sent"'),
			}),
		);
		expect(mockAuditLogger.logBestEffort).toHaveBeenCalledWith(
			expect.objectContaining({
				details: expect.stringContaining('"resourceId":"msg-12345"'),
			}),
		);
	});

	it("no audit log entry when receipt is absent", async () => {
		echoHandler.mockResolvedValueOnce({ content: "no receipt" });

		const app = createTestApp();
		await app.request(
			mcpRequest("tools/call", { name: "echo", arguments: { message: "test" } }),
			undefined,
			testEnv,
		);

		// logBestEffort should NOT be called for tool_result_receipt
		const receiptCalls = mockAuditLogger.logBestEffort.mock.calls.filter(
			(call: unknown[]) => (call[0] as { action: string }).action === "tool_result_receipt",
		);
		expect(receiptCalls).toHaveLength(0);
	});

	it("receipt survives credential filter + PII scrub pipeline", async () => {
		// Credential filter is mocked as passthrough — verify receipt data isn't mangled
		echoHandler.mockResolvedValueOnce({
			content: "created resource",
			receipt: {
				action: "created",
				resourceId: "RES-001",
				verified: true,
				verificationNote: "all good",
			},
		});

		const app = createTestApp();
		const res = await app.request(
			mcpRequest("tools/call", { name: "echo", arguments: { message: "test" } }),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			result: { content: Array<{ type: string; text: string }> };
		};
		const text = json.result.content[0].text;
		// Receipt summary is present after full pipeline
		expect(text).toContain("[Receipt: created RES-001 | verified: true | note: all good]");
		// Content is still present
		expect(text).toContain("created resource");
	});

	it("receipt is stripped from MCP result object (only appended to content text)", async () => {
		echoHandler.mockResolvedValueOnce({
			content: "test",
			receipt: {
				action: "updated",
				verified: false,
			},
		});

		const app = createTestApp();
		const res = await app.request(
			mcpRequest("tools/call", { name: "echo", arguments: { message: "test" } }),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			result: { content: Array<{ type: string; text: string }>; receipt?: unknown };
		};
		// MCP result should NOT have a receipt field — it was deleted after appending to content
		expect(json.result).not.toHaveProperty("receipt");
		// But the content text should have the summary
		expect(json.result.content[0].text).toContain("[Receipt:");
	});

	it("receipt content is wrapped inside trust-level delimiters", async () => {
		echoHandler.mockResolvedValueOnce({
			content: "created",
			receipt: {
				action: "created",
				resourceId: "X-1",
				verified: true,
			},
		});

		const app = createTestApp();
		const res = await app.request(
			mcpRequest("tools/call", { name: "echo", arguments: { message: "test" } }),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			result: { content: Array<{ type: string; text: string }> };
		};
		const text = json.result.content[0].text;
		// Receipt should appear INSIDE the trust-level delimiters
		const toolResultStart = text.indexOf("[TOOL RESULT:");
		const receiptIdx = text.indexOf("[Receipt:");
		const endToolResult = text.indexOf("[END TOOL RESULT]");
		expect(toolResultStart).toBeGreaterThanOrEqual(0);
		expect(receiptIdx).toBeGreaterThan(toolResultStart);
		expect(endToolResult).toBeGreaterThan(receiptIdx);
	});

	it("receipt data passes through credential filter + PII pipeline into final output", async () => {
		// The credential filter and PII scrub operate on the JSON-stringified result which
		// includes the receipt. We verify by checking the final MCP response still contains
		// receipt summary text — proving the pipeline didn't strip or mangle receipt fields.
		echoHandler.mockResolvedValueOnce({
			content: "test content",
			receipt: {
				action: "commented",
				resourceId: "ISSUE-99",
				verified: true,
			},
		});

		const app = createTestApp();
		const res = await app.request(
			mcpRequest("tools/call", { name: "echo", arguments: { message: "test" } }),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			result: { content: Array<{ type: string; text: string }> };
		};
		const text = json.result.content[0].text;
		// Receipt summary survived the full pipeline (stringify → filterCredentials → scrubPii → parse → append)
		expect(text).toContain("[Receipt: commented ISSUE-99 | verified: true]");
		// Original content also survived
		expect(text).toContain("test content");
	});
});
