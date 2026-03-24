#!/usr/bin/env node
/**
 * MCP stdio-to-HTTP bridge — forwards JSON-RPC 2.0 from stdin to the Worker's
 * MCP endpoint via HTTP POST, writes responses to stdout.
 *
 * OpenClaw spawns this as a local stdio MCP server. It bridges to the Worker's
 * HTTP MCP endpoint at MCP_SERVER_URL with Bearer auth via SANDBOX_AUTH_TOKEN.
 *
 * Notifications (messages without "id") are forwarded but responses are
 * suppressed — MCP notifications must not receive replies per JSON-RPC 2.0.
 *
 * No dependencies — Node 24 has native fetch and readline.
 */

const readline = require("readline");

const MCP_URL = process.env.MCP_SERVER_URL;
const AUTH_TOKEN = process.env.SANDBOX_AUTH_TOKEN;

if (!MCP_URL || !AUTH_TOKEN) {
	process.stderr.write("mcp-bridge: MCP_SERVER_URL and SANDBOX_AUTH_TOKEN are required\n");
	process.exit(1);
}

/** Safely extract error message from any thrown value. */
function errMsg(err) {
	return err instanceof Error ? err.message : String(err);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on("line", async (line) => {
	if (!line.trim()) return;

	// Detect notifications (no id) — forward but suppress response.
	// Per JSON-RPC 2.0, notifications MUST omit the id field entirely.
	// We only check for undefined (not null) to match the Worker's Zod schema.
	let isNotification = false;
	let requestId;
	try {
		const parsed = JSON.parse(line);
		requestId = parsed.id;
		isNotification = parsed.id === undefined;
	} catch (parseErr) {
		process.stderr.write(
			`mcp-bridge: failed to parse stdin as JSON (forwarding as request): ${errMsg(parseErr)} — line: ${line.slice(0, 200)}\n`,
		);
	}

	try {
		const res = await fetch(MCP_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${AUTH_TOKEN}`,
			},
			body: line,
		});
		// Only write response to stdout for requests (not notifications)
		if (!isNotification) {
			const text = await res.text();
			if (!res.ok) {
				process.stderr.write(
					`mcp-bridge: Worker returned HTTP ${res.status}: ${text.slice(0, 200)}\n`,
				);
				// Wrap non-2xx in JSON-RPC error so OpenClaw gets a valid response
				process.stdout.write(
					JSON.stringify({
						jsonrpc: "2.0",
						id: requestId ?? null,
						error: { code: -32603, message: `Worker HTTP ${res.status}: ${text.slice(0, 500)}` },
					}) + "\n",
				);
			} else {
				process.stdout.write(text + "\n");
			}
		}
	} catch (err) {
		const msg = errMsg(err);
		// Only send error response for requests (not notifications)
		if (!isNotification) {
			// Always emit a JSON-RPC error so OpenClaw doesn't hang
			process.stdout.write(
				JSON.stringify({
					jsonrpc: "2.0",
					id: requestId ?? null,
					error: { code: -32603, message: msg },
				}) + "\n",
			);
			process.stderr.write(`mcp-bridge: fetch failed: ${msg}\n`);
		} else {
			process.stderr.write(`mcp-bridge: notification forward failed: ${msg}\n`);
		}
	}
});
