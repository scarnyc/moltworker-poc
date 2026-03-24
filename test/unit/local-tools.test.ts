import { describe, expect, it } from "vitest";

/**
 * Tests for the local MCP tools server (container/local-tools.js).
 *
 * Since the vitest pool runs inside a Cloudflare Workers environment (no
 * child_process), we re-implement the validation and protocol logic as pure
 * functions and test them directly — matching the mcp-bridge.test.ts pattern.
 *
 * The actual local-tools.js is a standalone Node script. These tests verify
 * the core security-critical logic: input validation, credential filtering,
 * path traversal rejection, and JSON-RPC protocol conformance.
 */

// ---------------------------------------------------------------------------
// Re-implemented from container/local-tools.js — kept in sync
// ---------------------------------------------------------------------------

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

const MAX_ARGS = 20;
const SHELL_META_RE = /[;|&$`><\n\r\\]/;
const SUBSHELL_RE = /\$\(|\$\{/;

/**
 * Pure path.resolve reimplementation for Workers (no node:path available).
 * Handles absolute paths only (which is all we validate — args starting with /).
 */
function resolveAbsolutePath(p: string): string {
	const parts = p.split("/").filter(Boolean);
	const resolved: string[] = [];
	for (const part of parts) {
		if (part === ".") continue;
		if (part === "..") {
			resolved.pop();
		} else {
			resolved.push(part);
		}
	}
	return `/${resolved.join("/")}`;
}

function validateInput(command: string, args: string[]): string | null {
	if (!ALLOWED_COMMANDS.has(command)) {
		return `Command '${command}' is not in the allowed commands list`;
	}

	if (args.length > MAX_ARGS) {
		return `Too many arguments: ${args.length} exceeds maximum of ${MAX_ARGS}`;
	}

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (SHELL_META_RE.test(arg) || SUBSHELL_RE.test(arg)) {
			return `Argument ${i} contains forbidden shell metacharacters`;
		}

		if (arg === ".." || arg.split("/").some((seg) => seg === "..")) {
			return `Argument ${i} contains path traversal (..)`;
		}

		if (arg.includes("\0")) {
			return `Argument ${i} contains null byte`;
		}

		if (arg.startsWith("/")) {
			const resolved = resolveAbsolutePath(arg);
			// Append trailing slash so "/root/.openclaw/workspace" matches
			// root "/root/.openclaw/workspace/" — prevents prefix collisions
			const resolvedWithSlash = resolved.endsWith("/") ? resolved : `${resolved}/`;
			const isAllowed = ALLOWED_ROOTS.some((root) => resolvedWithSlash.startsWith(root));
			if (!isAllowed) {
				return `Path '${arg}' is outside allowed directories`;
			}
		}
	}

	return null;
}

// Credential patterns — same as container/local-tools.js
const CREDENTIAL_PATTERNS = [
	/[0-9]{8,10}:[A-Za-z0-9_-]{35}/g,
	/ghp_[0-9a-zA-Z]{34,}/g,
	/github_pat_[0-9a-zA-Z_]{82}/g,
	/sk-[a-zA-Z0-9]{32,}/g,
	/sk-ant-[a-zA-Z0-9_-]{90,}/g,
	/AIza[0-9A-Za-z_-]{35,}/g,
	/ya29\.[0-9A-Za-z_-]+/g,
	/ATATT[0-9A-Za-z_+/=-]{20,}/g,
	/AKIA[0-9A-Z]{16}/g,
	/BSA-[a-zA-Z0-9]{20,}/g,
	/bb_live_[a-zA-Z0-9]{20,}/g,
	/grnl-[a-zA-Z0-9_-]{10,}/g, // granola_api_key
	/MOLTWORKER_PLACEHOLDER_[A-Z_]+/g,
];

function filterCredentials(text: string): string {
	let filtered = text;
	for (const pattern of CREDENTIAL_PATTERNS) {
		pattern.lastIndex = 0;
		filtered = filtered.replace(pattern, "[REDACTED]");
	}
	return filtered;
}

// ---------------------------------------------------------------------------
// MCP protocol helpers — pure functions from local-tools.js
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

function handleInitialize(id: number | string) {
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

function handleToolsList(id: number | string) {
	return {
		jsonrpc: "2.0",
		id,
		result: { tools: [CONTAINER_SHELL_TOOL] },
	};
}

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC params are untyped
function handleToolsCall(id: number | string, params: any): any {
	const name = params?.name;
	if (name !== "container_shell") {
		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [{ type: "text", text: `Unknown tool: ${name}` }],
				isError: true,
			},
		};
	}

	const args = params?.arguments ?? {};
	const command = args.command;
	const cmdArgs = args.args || [];

	const validationError = validateInput(command, cmdArgs);
	if (validationError) {
		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [{ type: "text", text: validationError }],
				isError: true,
			},
		};
	}

	// In test context we can't actually execute — return a mock success
	return {
		jsonrpc: "2.0",
		id,
		result: {
			content: [{ type: "text", text: "(mock execution)" }],
			isError: false,
		},
	};
}

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC params are untyped
function handleMessage(parsed: any): any | null {
	if (parsed.id === undefined) {
		return null; // notification
	}

	const { id, method, params } = parsed;

	switch (method) {
		case "initialize":
			return handleInitialize(id);
		case "tools/list":
			return handleToolsList(id);
		case "tools/call":
			return handleToolsCall(id, params);
		default:
			return {
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `Method not found: ${method}` },
			};
	}
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Local MCP Tools — initialize", () => {
	it("returns server capabilities", () => {
		const response = handleInitialize(1);
		expect(response).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: {
				protocolVersion: "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: "moltworker-local", version: "1.0.0" },
			},
		});
	});

	it("preserves string id", () => {
		const response = handleInitialize("abc-123");
		expect(response.id).toBe("abc-123");
	});
});

describe("Local MCP Tools — tools/list", () => {
	it("returns container_shell tool", () => {
		const response = handleToolsList(2);
		expect(response.result.tools).toHaveLength(1);
		expect(response.result.tools[0].name).toBe("container_shell");
	});

	it("tool schema has command enum", () => {
		const response = handleToolsList(2);
		const tool = response.result.tools[0];
		expect(tool.inputSchema.properties.command.enum).toEqual([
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
	});

	it("tool schema requires command", () => {
		const response = handleToolsList(2);
		const tool = response.result.tools[0];
		expect(tool.inputSchema.required).toContain("command");
	});
});

describe("Local MCP Tools — input validation", () => {
	it("allows valid ls command with no args", () => {
		expect(validateInput("ls", [])).toBeNull();
	});

	it("allows valid ls command with allowed path", () => {
		expect(validateInput("ls", ["/root/.openclaw/workspace/"])).toBeNull();
	});

	it("allows valid cat with file in allowed root", () => {
		expect(validateInput("cat", ["/root/.openclaw/workspace/SOUL.md"])).toBeNull();
	});

	it("allows valid grep with args", () => {
		expect(validateInput("grep", ["-r", "TODO", "/root/.openclaw/workspace/"])).toBeNull();
	});

	it("allows paths under /tmp/", () => {
		expect(validateInput("cat", ["/tmp/test.txt"])).toBeNull();
	});

	it("allows paths under /root/.sessions/", () => {
		expect(validateInput("ls", ["/root/.sessions/current/"])).toBeNull();
	});

	it("allows paths under /root/skills/", () => {
		expect(validateInput("ls", ["/root/skills/"])).toBeNull();
	});

	it("allows all permitted commands", () => {
		for (const cmd of ALLOWED_COMMANDS) {
			expect(validateInput(cmd, [])).toBeNull();
		}
	});

	it("allows relative paths (non-absolute)", () => {
		// Relative paths are fine — they resolve against cwd which is
		// /root/.openclaw/workspace inside the container
		expect(validateInput("ls", ["subdir"])).toBeNull();
		expect(validateInput("cat", ["file.txt"])).toBeNull();
	});

	it("allows flag args without paths", () => {
		expect(validateInput("ls", ["-la"])).toBeNull();
		expect(validateInput("head", ["-n", "10"])).toBeNull();
	});

	// --- Rejection cases ---

	it("rejects command not in allowlist (rm)", () => {
		const err = validateInput("rm", ["-rf", "/"]);
		expect(err).toBe("Command 'rm' is not in the allowed commands list");
	});

	it("rejects command not in allowlist (bash)", () => {
		const err = validateInput("bash", ["-c", "echo hi"]);
		expect(err).toBe("Command 'bash' is not in the allowed commands list");
	});

	it("rejects command not in allowlist (curl)", () => {
		const err = validateInput("curl", ["http://evil.com"]);
		expect(err).toBe("Command 'curl' is not in the allowed commands list");
	});

	it("rejects command not in allowlist (chmod)", () => {
		const err = validateInput("chmod", ["777", "/tmp/foo"]);
		expect(err).toBe("Command 'chmod' is not in the allowed commands list");
	});

	it("rejects shell metacharacter: semicolon", () => {
		const err = validateInput("ls", ["; cat /etc/passwd"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects shell metacharacter: pipe", () => {
		const err = validateInput("ls", ["| cat"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects shell metacharacter: ampersand", () => {
		const err = validateInput("ls", ["&& rm -rf /"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects shell metacharacter: dollar sign", () => {
		const err = validateInput("cat", ["$HOME/.ssh/id_rsa"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects shell metacharacter: backtick", () => {
		const err = validateInput("cat", ["`whoami`"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects shell metacharacter: redirect >", () => {
		const err = validateInput("ls", ["> /tmp/exfil"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects shell metacharacter: redirect <", () => {
		const err = validateInput("cat", ["< /etc/shadow"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects shell metacharacter: backslash", () => {
		const err = validateInput("cat", ["/etc/pass\\wd"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects shell metacharacter: newline", () => {
		const err = validateInput("cat", ["file\nrm -rf /"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects subshell: $()", () => {
		const err = validateInput("cat", ["$(cat /etc/passwd)"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects subshell: ${}", () => {
		const err = validateInput("cat", ["${HOME}"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects path traversal: standalone ..", () => {
		const err = validateInput("ls", [".."]);
		expect(err).toContain("path traversal");
	});

	it("rejects path traversal: ../../../etc/passwd", () => {
		const err = validateInput("cat", ["../../../etc/passwd"]);
		expect(err).toContain("path traversal");
	});

	it("rejects path traversal: in middle of path", () => {
		const err = validateInput("cat", ["/root/.openclaw/workspace/../../etc/passwd"]);
		expect(err).toContain("path traversal");
	});

	it("rejects path traversal: trailing", () => {
		const err = validateInput("ls", ["/root/.openclaw/workspace/.."]);
		expect(err).toContain("path traversal");
	});

	it("rejects null byte in arg", () => {
		const err = validateInput("cat", ["/tmp/test\0.txt"]);
		expect(err).toContain("null byte");
	});

	it("rejects path outside allowed roots: /etc/passwd", () => {
		const err = validateInput("cat", ["/etc/passwd"]);
		expect(err).toBe("Path '/etc/passwd' is outside allowed directories");
	});

	it("rejects path outside allowed roots: /root/.ssh/id_rsa", () => {
		const err = validateInput("cat", ["/root/.ssh/id_rsa"]);
		expect(err).toBe("Path '/root/.ssh/id_rsa' is outside allowed directories");
	});

	it("rejects path outside allowed roots: /home/user/secret", () => {
		const err = validateInput("cat", ["/home/user/secret"]);
		expect(err).toBe("Path '/home/user/secret' is outside allowed directories");
	});

	it("rejects path that looks allowed but isn't: /root/.openclaw/not-workspace", () => {
		const err = validateInput("cat", ["/root/.openclaw/config.json"]);
		expect(err).toBe("Path '/root/.openclaw/config.json' is outside allowed directories");
	});

	it("rejects too many arguments (>20)", () => {
		const args = Array.from({ length: 21 }, (_, i) => `file${i}.txt`);
		const err = validateInput("ls", args);
		expect(err).toContain("Too many arguments");
		expect(err).toContain("21");
	});

	it("allows exactly 20 arguments", () => {
		const args = Array.from({ length: 20 }, (_, i) => `file${i}.txt`);
		expect(validateInput("ls", args)).toBeNull();
	});
});

describe("Local MCP Tools — credential filtering", () => {
	it("redacts Telegram bot token", () => {
		const input = "token is 1234567890:ABCDefghIJKLmnopQRSTuvwxyz123456789";
		const result = filterCredentials(input);
		expect(result).toContain("[REDACTED]");
		expect(result).not.toContain("1234567890:");
	});

	it("redacts GitHub PAT", () => {
		const input = "ghp_abcdefghijklmnopqrstuvwxyz12345678";
		const result = filterCredentials(input);
		expect(result).toBe("[REDACTED]");
	});

	it("redacts GitHub fine-grained PAT", () => {
		const token = `github_pat_${"a".repeat(82)}`;
		const result = filterCredentials(`key=${token}`);
		expect(result).toBe("key=[REDACTED]");
	});

	it("redacts OpenAI/Anthropic key (sk-*)", () => {
		const input = `sk-${"a".repeat(48)}`;
		const result = filterCredentials(input);
		expect(result).toBe("[REDACTED]");
	});

	it("redacts Anthropic API key (sk-ant-*)", () => {
		const input = `sk-ant-${"a".repeat(95)}`;
		const result = filterCredentials(input);
		expect(result).toBe("[REDACTED]");
	});

	it("redacts Google API key", () => {
		const input = `AIza${"a".repeat(35)}`;
		const result = filterCredentials(input);
		expect(result).toBe("[REDACTED]");
	});

	it("redacts Google OAuth token", () => {
		const input = "ya29.some-long-oauth-token-value";
		const result = filterCredentials(input);
		expect(result).toBe("[REDACTED]");
	});

	it("redacts Atlassian API token", () => {
		const input = `ATATT${"A".repeat(30)}`;
		const result = filterCredentials(input);
		expect(result).toBe("[REDACTED]");
	});

	it("redacts AWS access key", () => {
		const input = `AKIA${"A".repeat(16)}`;
		const result = filterCredentials(input);
		expect(result).toBe("[REDACTED]");
	});

	it("redacts Brave Search key", () => {
		const input = `BSA-${"a".repeat(25)}`;
		const result = filterCredentials(input);
		expect(result).toBe("[REDACTED]");
	});

	it("redacts Browserbase API key", () => {
		const input = `bb_live_${"a".repeat(25)}`;
		const result = filterCredentials(input);
		expect(result).toBe("[REDACTED]");
	});

	it("redacts moltworker placeholder", () => {
		const input = "MOLTWORKER_PLACEHOLDER_OPENAI_KEY";
		const result = filterCredentials(input);
		expect(result).toBe("[REDACTED]");
	});

	it("redacts multiple credentials in one string", () => {
		const input = `key1=ghp_abcdefghijklmnopqrstuvwxyz12345678 key2=AKIA${"A".repeat(16)}`;
		const result = filterCredentials(input);
		expect(result).toBe("key1=[REDACTED] key2=[REDACTED]");
	});

	it("passes through clean output unchanged", () => {
		const input = "total 16\ndrwxr-xr-x 2 root root 4096 Mar 24 SOUL.md\n";
		const result = filterCredentials(input);
		expect(result).toBe(input);
	});
});

describe("Local MCP Tools — JSON-RPC protocol", () => {
	it("initialize returns capabilities", () => {
		const msg = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
		const response = handleMessage(msg);
		expect(response.jsonrpc).toBe("2.0");
		expect(response.id).toBe(1);
		expect(response.result.serverInfo.name).toBe("moltworker-local");
		expect(response.result.serverInfo.version).toBe("1.0.0");
		expect(response.result.capabilities.tools).toBeDefined();
	});

	it("tools/list returns container_shell", () => {
		const msg = {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/list",
			params: {},
		};
		const response = handleMessage(msg);
		expect(response.result.tools).toHaveLength(1);
		expect(response.result.tools[0].name).toBe("container_shell");
	});

	it("notification (no id) returns null — no response", () => {
		const msg = {
			jsonrpc: "2.0",
			method: "notifications/initialized",
		};
		const response = handleMessage(msg);
		expect(response).toBeNull();
	});

	it("notification with params returns null", () => {
		const msg = {
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId: 5 },
		};
		const response = handleMessage(msg);
		expect(response).toBeNull();
	});

	it("unknown method returns -32601 error", () => {
		const msg = {
			jsonrpc: "2.0",
			id: 99,
			method: "resources/list",
			params: {},
		};
		const response = handleMessage(msg);
		expect(response.error.code).toBe(-32601);
		expect(response.error.message).toContain("Method not found");
		expect(response.error.message).toContain("resources/list");
	});

	it("id: null treated as request (not notification)", () => {
		const msg = {
			jsonrpc: "2.0",
			id: null,
			method: "tools/list",
			params: {},
		};
		const response = handleMessage(msg);
		expect(response).not.toBeNull();
		expect(response.id).toBeNull();
	});

	it("id: 0 treated as request (falsy but valid)", () => {
		const msg = {
			jsonrpc: "2.0",
			id: 0,
			method: "initialize",
			params: {},
		};
		const response = handleMessage(msg);
		expect(response).not.toBeNull();
		expect(response.id).toBe(0);
	});
});

describe("Local MCP Tools — path resolution edge cases", () => {
	it("rejects /root/.openclaw prefix that is not under workspace/", () => {
		const err = validateInput("cat", ["/root/.openclaw/openclaw.json"]);
		expect(err).toContain("outside allowed directories");
	});

	it("rejects /root prefix outside specific roots", () => {
		const err = validateInput("ls", ["/root/"]);
		expect(err).toContain("outside allowed directories");
	});

	it("allows deeply nested path under allowed root", () => {
		expect(validateInput("cat", ["/root/.openclaw/workspace/deep/nested/dir/file.txt"])).toBeNull();
	});

	it("rejects / (filesystem root)", () => {
		const err = validateInput("ls", ["/"]);
		expect(err).toContain("outside allowed directories");
	});

	it("rejects /proc", () => {
		const err = validateInput("cat", ["/proc/self/environ"]);
		expect(err).toContain("outside allowed directories");
	});

	it("rejects /dev", () => {
		const err = validateInput("cat", ["/dev/urandom"]);
		expect(err).toContain("outside allowed directories");
	});

	it("rejects /root/.openclaw/workspace-evil/ (prefix collision with workspace/)", () => {
		const err = validateInput("cat", ["/root/.openclaw/workspace-evil/secret.txt"]);
		expect(err).toContain("outside allowed directories");
	});

	it("rejects /root/.sessions-exfil/ (prefix collision with .sessions/)", () => {
		const err = validateInput("cat", ["/root/.sessions-exfil/data.txt"]);
		expect(err).toContain("outside allowed directories");
	});

	it("rejects /root/skills-extra/ (prefix collision with skills/)", () => {
		const err = validateInput("cat", ["/root/skills-extra/payload.sh"]);
		expect(err).toContain("outside allowed directories");
	});

	it("rejects /tmp-attack/ (prefix collision with /tmp/)", () => {
		const err = validateInput("cat", ["/tmp-attack/file.txt"]);
		expect(err).toContain("outside allowed directories");
	});
});

describe("Local MCP Tools — command injection defense", () => {
	it("rejects carriage return in arg", () => {
		const err = validateInput("cat", ["file.txt\rinjection"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("rejects embedded newline (CRLF injection)", () => {
		const err = validateInput("cat", ["file.txt\r\nrm -rf /"]);
		expect(err).toContain("forbidden shell metacharacters");
	});

	it("allows dots in filenames (not traversal)", () => {
		expect(validateInput("cat", ["/tmp/.hidden-file"])).toBeNull();
		expect(validateInput("cat", ["/tmp/file.tar.gz"])).toBeNull();
	});

	it("rejects dollar in environment variable expansion", () => {
		const err = validateInput("cat", ["$SANDBOX_AUTH_TOKEN"]);
		expect(err).toContain("forbidden shell metacharacters");
	});
});

describe("Local MCP Tools — tools/call protocol", () => {
	it("returns MCP result for valid container_shell command", () => {
		const result = handleMessage({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "container_shell", arguments: { command: "pwd" } },
		});
		expect(result.result).toBeDefined();
		expect(result.result.content).toHaveLength(1);
		expect(result.result.content[0].type).toBe("text");
		expect(result.result.isError).toBe(false);
		expect(result.error).toBeUndefined();
	});

	it("returns isError for unknown tool name", () => {
		const result = handleMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "unknown_tool", arguments: {} },
		});
		expect(result.result.isError).toBe(true);
		expect(result.result.content[0].text).toContain("Unknown tool");
		expect(result.error).toBeUndefined();
	});

	it("returns MCP isError result (not JSON-RPC error) for validation failure", () => {
		const result = handleMessage({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "container_shell", arguments: { command: "rm", args: ["-rf", "/"] } },
		});
		// Should be an MCP result with isError, NOT a JSON-RPC error
		expect(result.result).toBeDefined();
		expect(result.result.isError).toBe(true);
		expect(result.error).toBeUndefined();
	});

	it("defaults to empty args when args property is omitted", () => {
		const result = handleMessage({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "container_shell", arguments: { command: "pwd" } },
		});
		expect(result.result.isError).toBe(false);
	});
});
