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
	process.stderr.write(
		"mcp-bridge: MCP_SERVER_URL and SANDBOX_AUTH_TOKEN are required\n",
	);
	process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on("line", async (line) => {
	if (!line.trim()) return;

	// Detect notifications (no id) — forward but suppress response
	let isNotification = false;
	try {
		const parsed = JSON.parse(line);
		isNotification = parsed.id === undefined || parsed.id === null;
	} catch {
		// Not valid JSON — forward anyway, let Worker reject it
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
			process.stdout.write(text + "\n");
		}
	} catch (err) {
		// Only send error response for requests (not notifications)
		if (!isNotification) {
			try {
				const parsed = JSON.parse(line);
				process.stdout.write(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id ?? null,
						error: { code: -32603, message: err.message },
					}) + "\n",
				);
			} catch {
				process.stderr.write(`mcp-bridge: parse error: ${err.message}\n`);
			}
		} else {
			process.stderr.write(`mcp-bridge: notification forward failed: ${err.message}\n`);
		}
	}
});
