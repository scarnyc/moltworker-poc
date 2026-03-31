/**
 * MCP Client Gateway — proxies tool calls to external MCP servers.
 *
 * Uses raw fetch() with JSON-RPC 2.0 over HTTP POST (Streamable HTTP transport).
 * This avoids bundling the full MCP SDK client in the Worker.
 *
 * The gateway is stateless — each callTool() is an independent HTTP request.
 * Session/connection management is not needed for stateless tool calls.
 */
import { validateEgressUrl } from "../security/network-policy";
import type { ToolResult } from "../tools/registry";
import { type ExternalMcpServer, getExternalServer } from "./external-servers";

/** JSON-RPC 2.0 response shape */
interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: string | number;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		isError?: boolean;
	};
	error?: {
		code: number;
		message: string;
		data?: unknown;
	};
}

export interface McpClientDeps {
	fetch: typeof globalThis.fetch;
}

const defaultDeps: McpClientDeps = { fetch: globalThis.fetch };

/**
 * Call a tool on an external MCP server via Streamable HTTP.
 *
 * @param serverName — registered server name (e.g., "context7")
 * @param remoteName — tool name as the remote server knows it (may differ from our registry name)
 * @param args — tool arguments
 * @param deps — injectable fetch for testing
 */
export async function callExternalTool(
	serverName: string,
	remoteName: string,
	args: Record<string, unknown>,
	deps: McpClientDeps = defaultDeps,
): Promise<ToolResult> {
	const server = getExternalServer(serverName);
	if (!server) {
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

	// SSRF guard (Invariant #8, defense-in-depth)
	validateEgressUrl(server.url);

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
			return {
				content: `External MCP server ${server.name} returned ${response.status}: ${response.statusText}`,
				isError: true,
			};
		}

		const json = (await response.json()) as JsonRpcResponse;

		if (json.error) {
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
			return { content: textParts.join("\n") || "No content returned" };
		}

		// Fallback: stringify the entire result
		return { content: JSON.stringify(json.result ?? {}) };
	} catch (err) {
		if (err instanceof DOMException && err.name === "AbortError") {
			return {
				content: `External MCP server ${server.name} timed out after ${timeout}ms`,
				isError: true,
			};
		}
		return {
			content: `External MCP call failed: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	} finally {
		clearTimeout(timer);
	}
}
