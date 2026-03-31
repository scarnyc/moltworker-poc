/**
 * MCP Client Gateway — proxies tool calls to external MCP servers.
 *
 * Uses raw fetch() with JSON-RPC 2.0 over HTTP POST (Streamable HTTP transport).
 * This avoids bundling the full MCP SDK client in the Worker.
 *
 * Currently stateless — each callTool() is an independent HTTP request, since
 * Context7's endpoint does not require session init. Servers requiring session
 * management (e.g., Granola) use a dedicated client class.
 */
import { z } from "zod";
import { EgressError } from "../errors";
import { validateEgressUrl } from "../security/network-policy";
import type { ToolResult } from "../tools/registry";
import { type ExternalMcpServer, getExternalServer } from "./external-servers";

/** Zod schema for JSON-RPC 2.0 response validation (external input — per codebase convention). */
const JsonRpcResponseSchema = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number()]),
	result: z
		.object({
			content: z
				.array(
					z.object({
						type: z.string(),
						text: z.string().optional(),
					}),
				)
				.optional(),
			isError: z.boolean().optional(),
		})
		.optional(),
	error: z
		.object({
			code: z.number(),
			message: z.string(),
			data: z.unknown().optional(),
		})
		.optional(),
});

type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

export interface McpClientDeps {
	fetch: typeof globalThis.fetch;
}

const defaultDeps: McpClientDeps = {
	fetch: (...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args),
};

/**
 * Call a tool on an external MCP server via Streamable HTTP.
 *
 * @param serverName - registered server name (e.g., "context7")
 * @param remoteName - tool name as the remote server knows it (may differ from our registry name)
 * @param args - tool arguments
 * @param deps - injectable fetch for testing
 */
export async function callExternalTool(
	serverName: string,
	remoteName: string,
	args: Record<string, unknown>,
	deps: McpClientDeps = defaultDeps,
): Promise<ToolResult> {
	const server = getExternalServer(serverName);
	if (!server) {
		console.error(`[mcp-client] unknown_server: name="${serverName}"`);
		return { content: `Unknown external MCP server: ${serverName}`, isError: true };
	}

	return callRemoteTool(server, remoteName, args, deps);
}

/**
 * Low-level: call a tool on a specific external MCP server.
 */
async function callRemoteTool(
	server: ExternalMcpServer,
	toolName: string,
	args: Record<string, unknown>,
	deps: McpClientDeps,
): Promise<ToolResult> {
	const requestId = crypto.randomUUID();
	const timeout = server.timeout ?? 30_000;

	const body = JSON.stringify({
		jsonrpc: "2.0",
		id: requestId,
		method: "tools/call",
		params: { name: toolName, arguments: args },
	});

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json",
		...(server.headers ?? {}),
	};

	// SSRF guard (Invariant #8) — defense-in-depth; URL is from frozen EXTERNAL_MCP_SERVERS but validated per convention
	try {
		validateEgressUrl(server.url);
	} catch (egressErr) {
		const msg = egressErr instanceof Error ? egressErr.message : String(egressErr);
		console.error(
			`[mcp-client] SECURITY: egress_blocked server="${server.name}" url="${server.url}" reason="${msg}"`,
		);
		return {
			content: `External MCP server ${server.name} blocked by egress policy: ${msg}`,
			isError: true,
		};
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeout);

	try {
		const response = await deps.fetch(server.url, {
			method: "POST",
			headers,
			body,
			signal: controller.signal,
		});

		if (!response.ok) {
			console.error(
				`[mcp-client] http_error: server="${server.name}" tool="${toolName}" status=${response.status}`,
			);
			return {
				content: `External MCP server ${server.name} returned ${response.status}: ${response.statusText}`,
				isError: true,
			};
		}

		// Parse JSON separately — HTML error pages from load balancers produce cryptic SyntaxErrors
		let rawJson: unknown;
		try {
			rawJson = await response.json();
		} catch (parseErr) {
			console.error(
				`[mcp-client] json_parse_error: server="${server.name}" tool="${toolName}" status=${response.status}`,
			);
			return {
				content: `External MCP server ${server.name} returned invalid JSON (HTTP ${response.status}). The server may be returning an error page.`,
				isError: true,
			};
		}

		// Validate JSON-RPC response structure with Zod (external input — per codebase convention)
		const parsed = JsonRpcResponseSchema.safeParse(rawJson);
		if (!parsed.success) {
			console.error(
				`[mcp-client] invalid_jsonrpc: server="${server.name}" tool="${toolName}" issues=${JSON.stringify(parsed.error.issues).slice(0, 300)}`,
			);
			return {
				content: `External MCP server ${server.name} returned invalid JSON-RPC response`,
				isError: true,
			};
		}

		const json: JsonRpcResponse = parsed.data;

		// Validate response ID matches request (JSON-RPC 2.0 correlation)
		if (json.id !== requestId) {
			console.error(
				`[mcp-client] id_mismatch: server="${server.name}" tool="${toolName}" expected="${requestId}" got="${json.id}"`,
			);
			return {
				content: `JSON-RPC response ID mismatch: expected ${requestId}, got ${json.id}`,
				isError: true,
			};
		}

		if (json.error) {
			console.error(
				`[mcp-client] jsonrpc_error: server="${server.name}" tool="${toolName}" code=${json.error.code} message="${json.error.message}"`,
			);
			return {
				content: `External MCP error [${json.error.code}]: ${json.error.message}`,
				isError: true,
			};
		}

		// Extract text content from MCP response
		const resultContent = json.result?.content;
		if (Array.isArray(resultContent)) {
			const textParts = resultContent
				.filter((c) => c.type === "text" && typeof c.text === "string")
				.map((c) => c.text as string);
			if (textParts.length === 0) {
				console.warn(
					`[mcp-client] no_text_content: server="${server.name}" tool="${toolName}" — content array has no text entries`,
				);
				return { content: "No text content returned from external MCP server", isError: true };
			}
			return { content: textParts.join("\n") };
		}

		// Non-standard response format — log and flag as error
		console.warn(
			`[mcp-client] unexpected_response_format: server="${server.name}" tool="${toolName}" — no content array in result`,
		);
		return { content: JSON.stringify(json.result ?? {}), isError: true };
	} catch (err) {
		if (err instanceof DOMException && err.name === "AbortError") {
			console.error(
				`[mcp-client] timeout: server="${server.name}" tool="${toolName}" timeout=${timeout}ms`,
			);
			return {
				content: `External MCP server ${server.name} timed out after ${timeout}ms`,
				isError: true,
			};
		}
		if (err instanceof EgressError) {
			console.error(
				`[mcp-client] SECURITY: egress_error server="${server.name}" tool="${toolName}" reason="${err.message}"`,
			);
			return {
				content: `External MCP server ${server.name} blocked by egress policy: ${err.message}`,
				isError: true,
			};
		}
		const message = err instanceof Error ? err.message : String(err);
		console.error(
			`[mcp-client] fetch_error: server="${server.name}" tool="${toolName}" error="${message}"`,
		);
		return {
			content: `External MCP call failed: ${message}`,
			isError: true,
		};
	} finally {
		clearTimeout(timer);
	}
}
