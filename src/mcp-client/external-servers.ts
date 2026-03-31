/**
 * External MCP server registry — configuration for remote MCP backends
 * that the Worker proxies on behalf of agents.
 *
 * Each entry defines a remote MCP server endpoint. Tools from these servers
 * are registered in TOOL_REGISTRY and go through the full 13-invariant
 * security pipeline.
 */
export interface ExternalMcpServer {
	/** Unique server identifier (e.g., "context7") */
	name: string;
	/** Remote MCP endpoint URL (Streamable HTTP) */
	url: string;
	/** Service category for audit logging (e.g., "external:context7") */
	service: string;
	/** Optional auth headers (e.g., Bearer tokens) */
	headers?: Record<string, string>;
	/** Per-call timeout in ms (default: 30_000) */
	timeout?: number;
}

export const EXTERNAL_MCP_SERVERS: readonly ExternalMcpServer[] = Object.freeze([
	Object.freeze({
		name: "context7",
		url: "https://mcp.context7.com/mcp",
		service: "external:context7",
		timeout: 15_000,
	}),
]);

/** Look up an external MCP server by name. */
export function getExternalServer(name: string): ExternalMcpServer | undefined {
	return EXTERNAL_MCP_SERVERS.find((s) => s.name === name);
}
