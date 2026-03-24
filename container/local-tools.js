#!/usr/bin/env node
/**
 * Local MCP tools server — provides container_shell for read-only container
 * inspection. Runs alongside mcp-bridge.js as a stdio MCP server (JSON-RPC 2.0).
 *
 * OpenClaw spawns this as a local stdio MCP server. It executes safe, read-only
 * commands inside the container filesystem, filters credentials from output,
 * and sends async audit events to the Worker.
 *
 * No npm dependencies — uses only Node 24 builtins and globals (readline, child_process, path, crypto, fetch).
 */

const readline = require("node:readline");
const { execFile } = require("node:child_process");
const path = require("node:path");
const crypto = require("node:crypto");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const WORKER_URL = process.env.WORKER_URL;
const AUTH_TOKEN = process.env.SANDBOX_AUTH_TOKEN;
const SESSION_ID = process.env.SESSION_ID || "unknown";
const MAX_OUTPUT_BYTES = 65536; // 64KB
const EXEC_TIMEOUT_MS = 5000;
const MAX_ARGS = 20;

const ALLOWED_COMMANDS = new Set([
	"ls",
	"cat",
	"head",
	"tail",
	"grep",
	"find",
	"wc",
	"file",
	"du",
	"tree",
	"pwd",
	"stat",
]);

const ALLOWED_ROOTS = ["/root/.openclaw/workspace/", "/root/.sessions/", "/root/skills/", "/tmp/"];

// Shell metacharacter pattern — reject any arg containing these
const SHELL_META_RE = /[;|&$`><\n\r\\]/;
const SUBSHELL_RE = /\$\(|\$\{/;

// 13 patterns — KEEP IN SYNC with src/security/credential-patterns.ts
const CREDENTIAL_PATTERNS = [
	/[0-9]{8,10}:[A-Za-z0-9_-]{35}/g, // telegram_bot_token
	/ghp_[0-9a-zA-Z]{34,}/g, // github_pat
	/github_pat_[0-9a-zA-Z_]{82}/g, // github_fine_grained
	/sk-[a-zA-Z0-9]{32,}/g, // openai_anthropic_key
	/sk-ant-[a-zA-Z0-9_-]{90,}/g, // anthropic_api_key
	/AIza[0-9A-Za-z_-]{35,}/g, // google_api_key
	/ya29\.[0-9A-Za-z_-]+/g, // google_oauth_token
	/ATATT[0-9A-Za-z_+/=-]{20,}/g, // atlassian_api_token
	/AKIA[0-9A-Z]{16}/g, // aws_access_key
	/BSA-[a-zA-Z0-9]{20,}/g, // brave_search_key
	/bb_live_[a-zA-Z0-9]{20,}/g, // browserbase_api_key
	/grnl-[a-zA-Z0-9_-]{10,}/g, // granola_api_key
	/MOLTWORKER_PLACEHOLDER_[A-Z_]+/g, // moltworker_placeholder
];

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

const CONTAINER_SHELL_TOOL = {
	name: "container_shell",
	description:
		"Execute read-only shell commands for container inspection. Commands are restricted to a safe allowlist and paths are validated against allowed directories.",
	inputSchema: {
		type: "object",
		properties: {
			command: {
				type: "string",
				description: "Command to execute",
				enum: [
					"ls",
					"cat",
					"head",
					"tail",
					"grep",
					"find",
					"wc",
					"file",
					"du",
					"tree",
					"pwd",
					"stat",
				],
			},
			args: {
				type: "array",
				items: { type: "string" },
				description: "Command arguments. Paths must be under allowed directories.",
				maxItems: 20,
			},
		},
		required: ["command"],
	},
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validate the command and args. Returns null if valid, or an error message string.
 */
function validateInput(command, args) {
	// (a) Command in allowlist
	if (!ALLOWED_COMMANDS.has(command)) {
		return `Command '${command}' is not in the allowed commands list`;
	}

	// (b) Args count
	if (args.length > MAX_ARGS) {
		return `Too many arguments: ${args.length} exceeds maximum of ${MAX_ARGS}`;
	}

	// Per-arg validation
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		// (c) Shell metacharacters
		if (SHELL_META_RE.test(arg) || SUBSHELL_RE.test(arg)) {
			return `Argument ${i} contains forbidden shell metacharacters`;
		}

		// (d) Path traversal — reject ".." as standalone or within path segments
		// Split on / and check each segment
		if (arg === ".." || arg.split("/").some((seg) => seg === "..")) {
			return `Argument ${i} contains path traversal (..)`;
		}

		// (e) Null bytes
		if (arg.includes("\0")) {
			return `Argument ${i} contains null byte`;
		}

		// (f) Absolute path validation
		if (arg.startsWith("/")) {
			const resolved = path.resolve(arg);
			// Append trailing slash so "/root/.openclaw/workspace" matches
			// root "/root/.openclaw/workspace/" — prevents prefix collisions
			// like "/root/.openclaw/workspace-evil/" matching.
			const resolvedWithSlash = resolved.endsWith("/") ? resolved : `${resolved}/`;
			const isAllowed = ALLOWED_ROOTS.some((root) => resolvedWithSlash.startsWith(root));
			if (!isAllowed) {
				return `Path '${arg}' is outside allowed directories`;
			}
		}
	}

	return null;
}

// ---------------------------------------------------------------------------
// Credential filtering
// ---------------------------------------------------------------------------

function filterCredentials(text) {
	let filtered = text;
	for (const pattern of CREDENTIAL_PATTERNS) {
		// Reset lastIndex since we reuse regex objects with /g flag
		pattern.lastIndex = 0;
		filtered = filtered.replace(pattern, "[REDACTED]");
	}
	return filtered;
}

// ---------------------------------------------------------------------------
// Command execution
// ---------------------------------------------------------------------------

function executeCommand(command, args) {
	return new Promise((resolve) => {
		const startTime = Date.now();

		execFile(
			command,
			args,
			{
				timeout: EXEC_TIMEOUT_MS,
				maxBuffer: MAX_OUTPUT_BYTES,
				env: {
					PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
				},
				cwd: "/root/.openclaw/workspace",
			},
			(error, stdout, stderr) => {
				const durationMs = Date.now() - startTime;

				let output = stdout || "";
				if (stderr) {
					output += `${output ? "\n" : ""}[stderr] ${stderr}`;
				}

				let isError = false;
				let exitCode = 0;

				if (error) {
					isError = true;

					if (error.killed) {
						exitCode = 137; // SIGKILL convention
						output += "\n[TRUNCATED] Command timed out after 5 seconds";
					} else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
						exitCode = 0; // Partial output is still useful
						output += "\n[TRUNCATED at 64KB]";
					} else if (error.code === "ENOENT") {
						exitCode = 127; // Standard "command not found"
						output = "Command not found";
					} else if (error.code === "EACCES") {
						exitCode = 126; // Standard "permission denied"
						output = "Permission denied";
					} else {
						exitCode = typeof error.code === "number" ? error.code : 1;
					}
				}

				// Truncate combined output to 64KB
				if (Buffer.byteLength(output, "utf8") > MAX_OUTPUT_BYTES) {
					output = `${output.slice(0, MAX_OUTPUT_BYTES)}\n[TRUNCATED at 64KB]`;
				}

				// Filter credentials from output
				output = filterCredentials(output);

				resolve({
					output,
					isError,
					exitCode,
					durationMs,
					outputBytes: Buffer.byteLength(output, "utf8"),
				});
			},
		);
	});
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

let workerUrlWarned = false;

function sendAudit(details) {
	if (!WORKER_URL) {
		if (!workerUrlWarned) {
			process.stderr.write("local-tools: WORKER_URL not set, skipping audit\n");
			workerUrlWarned = true;
		}
		return;
	}

	const body = {
		requestId: crypto.randomUUID(),
		action: "container_shell",
		actor: "container",
		details,
		sessionId: SESSION_ID,
		timestamp: new Date().toISOString(),
	};

	fetch(`${WORKER_URL}/api/sandbox/audit`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${AUTH_TOKEN}`,
		},
		body: JSON.stringify(body),
	})
		.then((res) => {
			if (!res.ok) {
				process.stderr.write(`local-tools: audit POST returned HTTP ${res.status}\n`);
			}
		})
		.catch((err) => {
			process.stderr.write(
				`local-tools: audit POST failed: ${err instanceof Error ? err.message : String(err)}\n`,
			);
		});
}

// ---------------------------------------------------------------------------
// MCP protocol handlers
// ---------------------------------------------------------------------------

function handleInitialize(id) {
	return {
		jsonrpc: "2.0",
		id,
		result: {
			protocolVersion: "2024-11-05",
			capabilities: { tools: {} },
			serverInfo: { name: "moltworker-local", version: "1.0.0" },
		},
	};
}

function handleToolsList(id) {
	return {
		jsonrpc: "2.0",
		id,
		result: { tools: [CONTAINER_SHELL_TOOL] },
	};
}

async function handleToolsCall(id, params) {
	const toolName = params?.name;
	const args = params?.arguments || {};

	if (toolName !== "container_shell") {
		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
				isError: true,
			},
		};
	}

	const command = args.command;
	const cmdArgs = args.args || [];

	// Validate
	const validationError = validateInput(command, cmdArgs);
	if (validationError) {
		sendAudit({
			command,
			args: cmdArgs,
			exitCode: null,
			outputBytes: 0,
			durationMs: 0,
			blocked: true,
			blockReason: validationError,
		});

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [{ type: "text", text: validationError }],
				isError: true,
			},
		};
	}

	// Audit before execution (Invariant #2: logged before execution)
	sendAudit({
		command,
		args: cmdArgs,
		exitCode: null,
		outputBytes: 0,
		durationMs: 0,
		blocked: false,
		blockReason: null,
	});

	// Execute
	const result = await executeCommand(command, cmdArgs);

	return {
		jsonrpc: "2.0",
		id,
		result: {
			content: [{ type: "text", text: result.output || "(empty output)" }],
			isError: result.isError,
		},
	};
}

// ---------------------------------------------------------------------------
// JSON-RPC dispatch
// ---------------------------------------------------------------------------

async function handleMessage(line) {
	let parsed;
	try {
		parsed = JSON.parse(line);
	} catch {
		return {
			jsonrpc: "2.0",
			id: null,
			error: { code: -32700, message: "Parse error" },
		};
	}

	// Notifications (no id) — silently ignore
	if (parsed.id === undefined) {
		return null;
	}

	const { id, method, params } = parsed;

	switch (method) {
		case "initialize":
			return handleInitialize(id);

		case "tools/list":
			return handleToolsList(id);

		case "tools/call":
			return await handleToolsCall(id, params);

		default:
			return {
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `Method not found: ${method}` },
			};
	}
}

// ---------------------------------------------------------------------------
// Main — readline on stdin
// ---------------------------------------------------------------------------

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on("line", async (line) => {
	if (!line.trim()) return;

	try {
		const response = await handleMessage(line);
		if (response !== null) {
			process.stdout.write(`${JSON.stringify(response)}\n`);
		}
	} catch (err) {
		process.stderr.write(
			`local-tools: unhandled error: ${err instanceof Error ? err.message : String(err)}\n`,
		);
	}
});

rl.on("error", (err) => {
	process.stderr.write(
		`local-tools: readline error: ${err instanceof Error ? err.message : String(err)}\n`,
	);
});

rl.on("close", () => {
	process.stderr.write("local-tools: stdin closed, shutting down\n");
});
