import type { Context } from "hono";
import { z } from "zod";
import { requestConfirmation } from "../security/confirmation-gate";
import { filterCredentials } from "../security/credential-filter";
import { getTool, isToolSensitive, mcpToolsList } from "../tools/registry";
import type { Env } from "../types";

/** MCP JSON-RPC 2.0 request schema */
const McpRequestSchema = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number()]),
	method: z.string(),
	params: z.record(z.unknown()).optional(),
});

type McpRequest = z.infer<typeof McpRequestSchema>;

/**
 * POST /api/mcp — MCP server handler (security boundary)
 *
 * Every OpenClaw MCP tool call flows through this handler.
 * Auth is validated by sandboxAuth() middleware registered in worker.ts.
 *
 * Flow for tools/call:
 * 1. Parse JSON-RPC 2.0 request (Zod)
 * 2. Look up tool in registry by name (JSON-RPC error if not found)
 * 3. Validate tool arguments with tool's Zod schema
 * 4. Audit log every call (Invariant #2)
 * 5. If tool.requiresHitl → call confirmation gate (Invariant #3)
 * 6. Execute tool handler with env
 * 7. Apply credential filter on response (Invariant #1)
 * 8. Return JSON-RPC 2.0 success response
 */
export async function handleMcpRequest(c: Context<{ Bindings: Env }>): Promise<Response> {
	// Parse MCP request body
	const body = await c.req.json().catch(() => null);
	const parsed = McpRequestSchema.safeParse(body);
	if (!parsed.success) {
		return c.json(
			{
				jsonrpc: "2.0",
				id: null,
				error: {
					code: -32600,
					message: "Invalid MCP request",
					data: parsed.error.issues,
				},
			},
			400,
		);
	}

	const request: McpRequest = parsed.data;

	// Route by method
	if (request.method === "tools/list") {
		return c.json({ jsonrpc: "2.0", id: request.id, result: mcpToolsList() });
	}

	if (request.method === "tools/call") {
		return handleToolCall(c, request);
	}

	return c.json(
		{
			jsonrpc: "2.0",
			id: request.id,
			error: { code: -32601, message: "Method not found" },
		},
		404,
	);
}

async function handleToolCall(
	c: Context<{ Bindings: Env }>,
	request: McpRequest,
): Promise<Response> {
	const params = request.params as
		| { name?: string; arguments?: Record<string, unknown> }
		| undefined;
	const toolName = params?.name;

	if (!toolName) {
		return c.json(
			{
				jsonrpc: "2.0",
				id: request.id,
				error: { code: -32602, message: "Missing tool name" },
			},
			400,
		);
	}

	const tool = getTool(toolName);
	if (!tool) {
		return c.json(
			{
				jsonrpc: "2.0",
				id: request.id,
				error: { code: -32602, message: `Unknown tool: ${toolName}` },
			},
			404,
		);
	}

	// Validate tool arguments
	const inputParsed = tool.inputSchema.safeParse(params?.arguments ?? {});
	if (!inputParsed.success) {
		return c.json(
			{
				jsonrpc: "2.0",
				id: request.id,
				error: {
					code: -32602,
					message: "Invalid tool arguments",
					data: inputParsed.error.issues,
				},
			},
			400,
		);
	}

	// Audit log every tool call (Invariant #2)
	const requestId = c.req.header("X-Request-ID") ?? crypto.randomUUID();
	try {
		await c.env.DB.prepare(
			"INSERT INTO audit_log (request_id, action, actor, details, created_at) VALUES (?, ?, ?, ?, ?)",
		)
			.bind(
				requestId,
				"mcp_tool_call",
				"sandbox",
				JSON.stringify({ tool: toolName, args: inputParsed.data }),
				new Date().toISOString(),
			)
			.run();
	} catch (auditErr) {
		console.error(
			`[${requestId}] SECURITY: audit_log insert failed for tool="${toolName}"`,
			auditErr instanceof Error ? auditErr.message : auditErr,
		);
		return c.json(
			{
				jsonrpc: "2.0",
				id: request.id,
				error: {
					code: -32000,
					message: "Audit log unavailable — tool execution blocked for security",
				},
			},
			503,
		);
	}

	// HITL gate for sensitive tools (Invariant #3)
	if (isToolSensitive(toolName)) {
		const confirmation = await requestConfirmation(c.env as unknown as Record<string, unknown>, {
			toolName,
			args: inputParsed.data as Record<string, unknown>,
			requestId,
			sessionId: c.req.header("X-Session-ID") ?? requestId,
		});

		if (confirmation.status === "pending") {
			return c.json({
				jsonrpc: "2.0",
				id: request.id,
				result: {
					status: "pending_confirmation",
					confirmation_id: confirmation.confirmationId,
					message: `Action "${toolName}" requires approval. Check Telegram.`,
				},
			});
		}

		if (confirmation.status === "denied") {
			return c.json({
				jsonrpc: "2.0",
				id: request.id,
				result: {
					status: "denied",
					message: "Action was denied by the user.",
				},
			});
		}

		// status === "approved" — continue to execution
	}

	// Execute tool with env for credential injection
	let result: { content: string };
	try {
		result = await tool.handler(inputParsed.data, c.env as unknown as Record<string, unknown>);
	} catch (toolErr) {
		const message = toolErr instanceof Error ? toolErr.message : "Unknown tool error";
		console.error(`[${requestId}] tool_error: tool="${toolName}" error="${message}"`);
		return c.json(
			{
				jsonrpc: "2.0",
				id: request.id,
				error: { code: -32000, message: filterCredentials(`Tool execution failed: ${message}`) },
			},
			500,
		);
	}

	// Apply credential filter to response (Invariant #1)
	const filtered = filterCredentials(JSON.stringify(result));
	let filteredResult: unknown;
	try {
		filteredResult = JSON.parse(filtered);
	} catch {
		filteredResult = { content: filtered, isError: false };
	}

	return c.json({
		jsonrpc: "2.0",
		id: request.id,
		result: filteredResult,
	});
}
