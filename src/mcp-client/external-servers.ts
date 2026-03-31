/**
 * External MCP server registry — configuration for remote MCP backends
 * that the Worker proxies on behalf of agents.
 *
 * Each entry defines a remote MCP server endpoint. Tools from these servers
 * are registered in TOOL_REGISTRY and go through the Worker MCP security pipeline
 * (audit, rate limiting, loop guard, tool policy, credential/PII filtering, injection scan).
 */
export interface ExternalMcpServer {
	/** Unique server identifier (e.g., "context7") */
	name: string;
	/** Remote MCP endpoint URL (Streamable HTTP) */
	url: string;
	/** Service category for audit logging (e.g., "external:context7") */
	service: string;
	/** Optional auth headers (e.g., Bearer tokens). Must not contain long-lived credentials — use Worker env injection instead. */
	headers?: Record<string, string>;
	/** Per-call timeout in ms (default: 30_000). Also set per-tool timeout in mcp-server.ts TOOL_TIMEOUTS — the lower wins via Promise.race. */
	timeout?: number;
}

export const EXTERNAL_MCP_SERVERS: readonly ExternalMcpServer[] = Object.freeze([
	Object.freeze({
		name: "context7",
		url: "https://mcp.context7.com/mcp",
		service: "external:context7",
		timeout: 15_000, // Context7 responses are typically fast; 15s is generous
	}),
]);

// Assert name uniqueness at module load — prevents silent shadowing via .find()
const names = EXTERNAL_MCP_SERVERS.map((s) => s.name);
if (new Set(names).size !== names.length) {
	throw new Error(
		`[external-servers] Duplicate server names detected: ${names.filter((n, i) => names.indexOf(n) !== i).join(", ")}`,
	);
}

/** Look up an external MCP server by name. */
export function getExternalServer(name: string): ExternalMcpServer | undefined {
	return EXTERNAL_MCP_SERVERS.find((s) => s.name === name);
}
