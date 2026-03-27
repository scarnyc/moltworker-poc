import { validateEgressUrl } from "../security/network-policy";

const GRANOLA_MCP_URL = "https://mcp.granola.ai/mcp";

/**
 * Minimal MCP Streamable HTTP client for Granola.
 * Handles session lifecycle, JSON/SSE response parsing, and auth.
 */
export class GranolaMcpClient {
	private sessionId: string | null = null;
	private initRetryCount = 0;
	private refreshAttempted = false;
	private readonly maxRetries = 1;

	constructor(
		private readonly getToken: () => Promise<string>,
		private readonly onTokenRefresh?: () => Promise<string>,
	) {}

	/**
	 * Call a tool on the Granola MCP server.
	 * Handles session init, expiry (404), and response parsing.
	 */
	async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
		if (!this.sessionId) {
			await this.initialize();
		}

		const token = await this.getToken();
		validateEgressUrl(GRANOLA_MCP_URL);
		const res = await fetch(GRANOLA_MCP_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				Authorization: `Bearer ${token}`,
				...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: crypto.randomUUID(),
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});

		// Session expired — re-initialize and retry once
		if (res.status === 404 && this.initRetryCount < this.maxRetries) {
			this.sessionId = null;
			this.initRetryCount++;
			const result = await this.callTool(name, args);
			this.initRetryCount = 0;
			return result;
		}

		// Auth failure — attempt token refresh if callback provided, otherwise fail fast
		if (res.status === 401) {
			if (this.onTokenRefresh && !this.refreshAttempted) {
				this.refreshAttempted = true;
				try {
					this.sessionId = null;
					await this.onTokenRefresh();
					const result = await this.callTool(name, args);
					return result;
				} finally {
					this.refreshAttempted = false;
				}
			}
			this.refreshAttempted = false;
			const body = await res.text().catch(() => "");
			throw new Error(`Granola MCP auth failed (401): ${body.slice(0, 200)}`);
		}

		// Other HTTP errors
		if (!res.ok) {
			const body = await res.text().catch(() => "");
			throw new Error(`Granola MCP error: ${res.status} ${res.statusText} — ${body.slice(0, 200)}`);
		}

		return this.parseResponse(res);
	}

	/**
	 * MCP initialize handshake — required before tools/call.
	 */
	private async initialize(): Promise<void> {
		const token = await this.getToken();
		validateEgressUrl(GRANOLA_MCP_URL);
		const res = await fetch(GRANOLA_MCP_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: crypto.randomUUID(),
				method: "initialize",
				params: {
					protocolVersion: "2025-03-26",
					capabilities: {},
					clientInfo: { name: "moltworker", version: "1.0.0" },
				},
			}),
		});

		if (!res.ok) {
			if (res.status === 401 && this.onTokenRefresh && !this.refreshAttempted) {
				this.refreshAttempted = true;
				try {
					await this.onTokenRefresh();
					await this.initialize();
					return;
				} finally {
					this.refreshAttempted = false;
				}
			}
			const body = await res.text().catch(() => "");
			if (res.status === 401) {
				throw new Error(`Granola MCP auth failed (401): ${body.slice(0, 200)}`);
			}
			throw new Error(`Granola MCP initialize failed: ${res.status} — ${body.slice(0, 200)}`);
		}

		// Capture session ID from response header
		const sid = res.headers.get("Mcp-Session-Id");
		if (sid) {
			this.sessionId = sid;
		}

		// Parse and discard the initialize result (we don't need capabilities)
		await this.parseResponse(res);

		// Send initialized notification (MCP spec requires this after initialize)
		if (this.sessionId) {
			validateEgressUrl(GRANOLA_MCP_URL);
			await fetch(GRANOLA_MCP_URL, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
					"Mcp-Session-Id": this.sessionId,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					method: "notifications/initialized",
				}),
			});
		}
	}

	/**
	 * Parse response — handles both JSON and SSE formats.
	 */
	private async parseResponse(res: Response): Promise<unknown> {
		const contentType = res.headers.get("Content-Type") || "";

		if (contentType.includes("text/event-stream")) {
			return this.parseSSE(await res.text());
		}

		// Default: JSON response
		const data = (await res.json()) as {
			result?: unknown;
			error?: { code: number; message: string };
		};

		// JSON-RPC error
		if (data.error) {
			throw new Error(`Granola MCP JSON-RPC error ${data.error.code}: ${data.error.message}`);
		}

		return data.result;
	}

	/**
	 * Parse SSE response — extract JSON-RPC result from event stream.
	 */
	private parseSSE(text: string): unknown {
		const events = text.split("\n\n");
		for (const event of events) {
			const lines = event.split("\n");
			for (const line of lines) {
				if (line.startsWith("data: ")) {
					try {
						const data = JSON.parse(line.slice(6));
						if (data.result !== undefined) return data.result;
						if (data.error) {
							throw new Error(
								`Granola MCP JSON-RPC error ${data.error.code}: ${data.error.message}`,
							);
						}
					} catch (e) {
						if (e instanceof SyntaxError) continue; // Skip non-JSON SSE events
						throw e; // Re-throw unexpected errors (including JSON-RPC errors)
					}
				}
			}
		}
		throw new Error("Granola MCP: no JSON-RPC result found in SSE stream");
	}

	/** Reset session (for testing or manual recovery). */
	resetSession(): void {
		this.sessionId = null;
	}
}
