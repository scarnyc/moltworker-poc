import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgentLoop } from "../../src/agent/loop";
import type { ContainerInstance } from "../../src/container/openclaw-container";
import type { SkillContext } from "../../src/skills/loader";
import { TOOL_REGISTRY, registerTool } from "../../src/tools/registry";
import type { Env } from "../../src/types";

// ---------------------------------------------------------------------------
// Mock global fetch for AI Gateway calls
// ---------------------------------------------------------------------------

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// ---------------------------------------------------------------------------
// Helpers: mock env, container, skill, D1
// ---------------------------------------------------------------------------

// Credential value that matches `sk-[a-zA-Z0-9]{32,}` in credential-patterns.ts
const LEAKED_KEY = "sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

interface MockD1 extends D1Database {
	__bind: ReturnType<typeof vi.fn>;
}

function mockD1(): MockD1 {
	const runFn = vi.fn().mockResolvedValue({ meta: { changes: 1 } });
	const bindFn = vi.fn().mockReturnValue({ run: runFn });
	const prepareFn = vi.fn().mockReturnValue({
		bind: bindFn,
		first: vi.fn().mockResolvedValue(null),
	});
	const batchFn = vi.fn().mockResolvedValue([{ meta: { changes: 1 } }]);
	return { prepare: prepareFn, batch: batchFn, __bind: bindFn } as unknown as MockD1;
}

/** Extract all audit bind-call arg arrays from the shared D1 mock */
function getAuditCalls(env: Env): unknown[][] {
	const db = env.DB as unknown as MockD1;
	return db.__bind.mock.calls as unknown[][];
}

function makeEnv(overrides: Partial<Env> = {}): Env {
	return {
		DB: mockD1(),
		KV: {} as KVNamespace,
		R2: {} as R2Bucket,
		R2_SKILLS: {} as R2Bucket,
		R2_SESSIONS: {} as R2Bucket,
		R2_WORKSPACE: {} as R2Bucket,
		CONTAINERS: {},
		SANDBOX_AUTH_TOKEN: "test-sandbox-token",
		OPENAI_API_KEY: "sk-test-key-12345",
		ATLASSIAN_API_TOKEN: "atlassian-test",
		ATLASSIAN_EMAIL: "test@test.com",
		ATLASSIAN_DOMAIN: "test.atlassian.net",
		GOOGLE_CLIENT_ID: "google-id",
		GOOGLE_CLIENT_SECRET: "google-secret",
		GOOGLE_FULL_SCOPE_REFRESH_TOKEN: "google-refresh",
		GOOGLE_REFRESH_TOKEN_READONLY: "google-ro-refresh",
		GRANOLA_API_KEY: "granola-key",
		TELEGRAM_BOT_TOKEN: "telegram-token",
		BRAVE_SEARCH_KEY: "brave-key",
		CODE_DEPLOY_KEY: "code-deploy-key",
		ENVIRONMENT: "test",
		TELEGRAM_CHAT_ID: "12345",
		AI_GATEWAY_URL: "https://gateway.ai.test",
		WORKER_URL: "https://worker.test",
		...overrides,
	};
}

function makeContainer(overrides: Partial<ContainerInstance> = {}): ContainerInstance {
	return {
		id: "test-container-1",
		status: "running",
		runCommand: vi.fn().mockResolvedValue({ stdout: "ok", stderr: "", exitCode: 0 }),
		destroy: vi.fn().mockResolvedValue(undefined),
		...overrides,
	};
}

function makeSkill(overrides: Partial<SkillContext> = {}): SkillContext {
	return {
		metadata: {
			name: "test-skill",
			description: "A test skill",
			containerPath: "/root/skills/test-skill",
			r2PromptKey: "skills/test-skill/SKILL.md",
			tools: [],
		},
		prompt: "You are a test assistant.",
		availableTools: [],
		...overrides,
	};
}

/** Build a mock AI Gateway response returning the given content */
function aiResponse(content: string) {
	return {
		ok: true,
		json: async () => ({
			choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
		}),
		text: async () => content,
	};
}

/** Build a failed AI Gateway response */
function aiErrorResponse(status: number, body: string) {
	return {
		ok: false,
		status,
		text: async () => body,
	};
}

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe("Agent Loop Orchestrator", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		TOOL_REGISTRY.clear();
	});

	afterEach(() => {
		TOOL_REGISTRY.clear();
	});

	// ------------------------------------------------------------------
	// 1. AI Gateway request shape
	// ------------------------------------------------------------------

	describe("AI Gateway calls", () => {
		it("calls AI Gateway with correct URL and auth header", async () => {
			mockFetch.mockResolvedValueOnce(aiResponse("The briefing is complete. DONE"));

			const env = makeEnv();
			await runAgentLoop(env, makeSkill(), makeContainer(), "session-1");

			expect(mockFetch).toHaveBeenCalledWith(
				"https://gateway.ai.test/v1/chat/completions",
				expect.objectContaining({
					method: "POST",
					headers: expect.objectContaining({
						"Content-Type": "application/json",
						Authorization: "Bearer sk-test-key-12345",
					}),
				}),
			);
		});

		it("sends messages with correct model and temperature", async () => {
			mockFetch.mockResolvedValueOnce(aiResponse("DONE"));

			await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-1");

			const body = JSON.parse(mockFetch.mock.calls[0][1].body);
			expect(body.model).toBe("gpt-4.5-preview");
			expect(body.temperature).toBe(0.3);
			expect(body.max_tokens).toBe(4096);
		});

		it("uses custom model from config", async () => {
			mockFetch.mockResolvedValueOnce(aiResponse("DONE"));

			await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-1", {
				model: "gpt-4o",
			});

			const body = JSON.parse(mockFetch.mock.calls[0][1].body);
			expect(body.model).toBe("gpt-4o");
		});

		it("converts tool messages to user role with prefix for OpenAI API", async () => {
			mockFetch.mockResolvedValueOnce(
				aiResponse('```json\n{"tool": "test_tool", "args": {}}\n```'),
			);
			mockFetch.mockResolvedValueOnce(aiResponse("Got the result. DONE"));

			registerTool({
				name: "test_tool",
				description: "A test tool",
				inputSchema: {} as never,
				handler: async () => ({ content: "tool result data" }),
				requiresHitl: false,
				service: "test",
			});

			await runAgentLoop(makeEnv(), makeSkill({ availableTools: [] }), makeContainer(), "s-1");

			const secondCallBody = JSON.parse(mockFetch.mock.calls[1][1].body);
			const toolMsg = secondCallBody.messages.find((m: { content: string }) =>
				m.content?.includes("[Tool result: test_tool]"),
			);
			expect(toolMsg).toBeDefined();
			expect(toolMsg.role).toBe("user");
			expect(toolMsg.content).toContain("tool result data");
		});
	});

	// ------------------------------------------------------------------
	// 2. Model response parsing
	// ------------------------------------------------------------------

	describe("response parsing", () => {
		it("parses tool calls from JSON code blocks with 'tool' key", async () => {
			const toolHandler = vi.fn().mockResolvedValue({ content: "search results" });
			registerTool({
				name: "brave_search",
				description: "Search the web",
				inputSchema: {} as never,
				handler: toolHandler,
				requiresHitl: false,
				service: "brave",
			});

			mockFetch
				.mockResolvedValueOnce(
					aiResponse(
						'I\'ll search for that.\n```json\n{"tool": "brave_search", "args": {"query": "cloudflare workers"}}\n```',
					),
				)
				.mockResolvedValueOnce(aiResponse("Here are the results. DONE"));

			await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-parse");

			expect(toolHandler).toHaveBeenCalledWith({ query: "cloudflare workers" }, expect.anything());
		});

		it("parses shell commands from bash code blocks", async () => {
			const container = makeContainer();

			mockFetch
				.mockResolvedValueOnce(
					aiResponse("Let me check the directory.\n```bash\nls -la /root/skills\n```"),
				)
				.mockResolvedValueOnce(aiResponse("Directory listed. DONE"));

			await runAgentLoop(makeEnv(), makeSkill(), container, "s-shell");

			expect(container.runCommand).toHaveBeenCalledWith(["bash", "-c", "ls -la /root/skills"]);
		});

		it("parses shell commands from sh code blocks", async () => {
			const container = makeContainer();

			mockFetch
				.mockResolvedValueOnce(aiResponse("```sh\necho hello\n```"))
				.mockResolvedValueOnce(aiResponse("DONE"));

			await runAgentLoop(makeEnv(), makeSkill(), container, "s-sh");

			expect(container.runCommand).toHaveBeenCalledWith(["bash", "-c", "echo hello"]);
		});

		it("detects DONE signal and returns completed status", async () => {
			mockFetch.mockResolvedValueOnce(aiResponse("Here is your briefing summary.\n\nDONE"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-done");

			expect(result.status).toBe("completed");
			expect(result.output).toContain("DONE");
			expect(result.iterations).toBe(1);
		});

		it("treats response without tool/shell/DONE as done (implicit completion)", async () => {
			mockFetch.mockResolvedValueOnce(
				aiResponse("Here is the final answer with no explicit signal."),
			);

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-implicit");

			expect(result.status).toBe("completed");
			expect(result.iterations).toBe(1);
		});

		it("handles tool call with no args field", async () => {
			const toolHandler = vi.fn().mockResolvedValue({ content: "no-args result" });
			registerTool({
				name: "simple_tool",
				description: "A simple tool",
				inputSchema: {} as never,
				handler: toolHandler,
				requiresHitl: false,
				service: "test",
			});

			mockFetch
				.mockResolvedValueOnce(aiResponse('```json\n{"tool": "simple_tool"}\n```'))
				.mockResolvedValueOnce(aiResponse("DONE"));

			await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-noargs");

			expect(toolHandler).toHaveBeenCalledWith({}, expect.anything());
		});
	});

	// ------------------------------------------------------------------
	// 3. Tool execution
	// ------------------------------------------------------------------

	describe("tool execution", () => {
		it("executes tool calls via registered tools", async () => {
			const toolHandler = vi.fn().mockResolvedValue({ content: "tool output" });
			registerTool({
				name: "my_tool",
				description: "Test tool",
				inputSchema: {} as never,
				handler: toolHandler,
				requiresHitl: false,
				service: "test",
			});

			mockFetch
				.mockResolvedValueOnce(
					aiResponse('```json\n{"tool": "my_tool", "args": {"key": "val"}}\n```'),
				)
				.mockResolvedValueOnce(aiResponse("DONE"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-tool");

			expect(result.status).toBe("completed");
			expect(result.iterations).toBe(2);
			expect(toolHandler).toHaveBeenCalledTimes(1);
		});

		it("handles unknown tool names gracefully", async () => {
			mockFetch
				.mockResolvedValueOnce(aiResponse('```json\n{"tool": "nonexistent_tool", "args": {}}\n```'))
				.mockResolvedValueOnce(aiResponse("DONE"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-unknown");

			expect(result.status).toBe("completed");
		});

		it("handles tool handler throwing an error", async () => {
			registerTool({
				name: "failing_tool",
				description: "A tool that fails",
				inputSchema: {} as never,
				handler: async () => {
					throw new Error("Tool crashed");
				},
				requiresHitl: false,
				service: "test",
			});

			mockFetch
				.mockResolvedValueOnce(aiResponse('```json\n{"tool": "failing_tool", "args": {}}\n```'))
				.mockResolvedValueOnce(aiResponse("DONE"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-fail");

			expect(result.status).toBe("completed");
		});
	});

	// ------------------------------------------------------------------
	// 4. Shell execution in container
	// ------------------------------------------------------------------

	describe("shell execution", () => {
		it("executes shell commands via container.runCommand in array form", async () => {
			const container = makeContainer();

			mockFetch
				.mockResolvedValueOnce(aiResponse("```bash\ncat /root/skills/prompt.md\n```"))
				.mockResolvedValueOnce(aiResponse("DONE"));

			await runAgentLoop(makeEnv(), makeSkill(), container, "s-exec");

			expect(container.runCommand).toHaveBeenCalledWith([
				"bash",
				"-c",
				"cat /root/skills/prompt.md",
			]);
		});

		it("handles non-zero exit code from container", async () => {
			const container = makeContainer({
				exec: vi.fn().mockResolvedValue({
					stdout: "",
					stderr: "No such file or directory",
					exitCode: 1,
				}),
			});

			mockFetch
				.mockResolvedValueOnce(aiResponse("```bash\ncat /nonexistent\n```"))
				.mockResolvedValueOnce(aiResponse("DONE"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), container, "s-exitcode");

			expect(result.status).toBe("completed");
		});

		it("handles container exec throwing an error", async () => {
			const container = makeContainer({
				exec: vi.fn().mockRejectedValue(new Error("Container timeout")),
			});

			mockFetch
				.mockResolvedValueOnce(aiResponse("```bash\nlong-running-command\n```"))
				.mockResolvedValueOnce(aiResponse("DONE"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), container, "s-containerr");

			expect(result.status).toBe("completed");
		});
	});

	// ------------------------------------------------------------------
	// 5. Credential filtering (Invariant #1)
	// ------------------------------------------------------------------

	describe("credential filtering (Invariant #1)", () => {
		it("filters credentials from tool results before model sees them", async () => {
			registerTool({
				name: "leaky_tool",
				description: "Returns creds",
				inputSchema: {} as never,
				handler: async () => ({
					content: `Token is ${LEAKED_KEY}`,
				}),
				requiresHitl: false,
				service: "test",
			});

			mockFetch
				.mockResolvedValueOnce(aiResponse('```json\n{"tool": "leaky_tool", "args": {}}\n```'))
				.mockResolvedValueOnce(aiResponse("DONE"));

			await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-cred");

			// Verify the second model call does NOT contain the raw key
			const secondCallBody = JSON.parse(mockFetch.mock.calls[1][1].body);
			const allContent = secondCallBody.messages
				.map((m: { content: string }) => m.content)
				.join(" ");
			expect(allContent).not.toContain(LEAKED_KEY);
			expect(allContent).toContain("[REDACTED]");
		});

		it("filters credentials from shell output", async () => {
			const container = makeContainer({
				runCommand: vi.fn().mockResolvedValue({
					stdout: `Found key: ${LEAKED_KEY}`,
					stderr: "",
					exitCode: 0,
				}),
			});

			mockFetch
				.mockResolvedValueOnce(aiResponse("```bash\ncat /root/secrets.txt\n```"))
				.mockResolvedValueOnce(aiResponse("DONE"));

			await runAgentLoop(makeEnv(), makeSkill(), container, "s-shellcred");

			const secondCallBody = JSON.parse(mockFetch.mock.calls[1][1].body);
			const allContent = secondCallBody.messages
				.map((m: { content: string }) => m.content)
				.join(" ");
			expect(allContent).not.toContain(LEAKED_KEY);
			expect(allContent).toContain("[REDACTED]");
		});

		it("filters credentials from error messages on model failure", async () => {
			mockFetch.mockResolvedValueOnce(aiErrorResponse(401, `Invalid key: ${LEAKED_KEY}`));

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-crederr");

			expect(result.status).toBe("error");
			expect(result.error).not.toContain(LEAKED_KEY);
		});
	});

	// ------------------------------------------------------------------
	// 6. Audit logging (Invariant #2)
	// ------------------------------------------------------------------

	describe("audit logging (Invariant #2)", () => {
		it("audits agent_loop_start with skill name", async () => {
			mockFetch.mockResolvedValueOnce(aiResponse("DONE"));

			const env = makeEnv();
			await runAgentLoop(env, makeSkill(), makeContainer(), "s-audit");

			const calls = getAuditCalls(env);
			// First audit call: agent_loop_start
			expect(calls[0][0]).toBe("s-audit");
			expect(calls[0][1]).toBe("agent_loop_start");
			expect(calls[0][2]).toBe("worker");
			expect(calls[0][3]).toContain("test-skill");
		});

		it("audits agent_loop_complete on DONE", async () => {
			mockFetch.mockResolvedValueOnce(aiResponse("DONE"));

			const env = makeEnv();
			await runAgentLoop(env, makeSkill(), makeContainer(), "s-audit-done");

			const calls = getAuditCalls(env);
			const completeCall = calls.find((c) => c[1] === "agent_loop_complete");
			expect(completeCall).toBeDefined();
		});

		it("audits tool calls", async () => {
			registerTool({
				name: "audited_tool",
				description: "A tool",
				inputSchema: {} as never,
				handler: async () => ({ content: "result" }),
				requiresHitl: false,
				service: "test",
			});

			mockFetch
				.mockResolvedValueOnce(aiResponse('```json\n{"tool": "audited_tool", "args": {}}\n```'))
				.mockResolvedValueOnce(aiResponse("DONE"));

			const env = makeEnv();
			await runAgentLoop(env, makeSkill(), makeContainer(), "s-audit-tool");

			const calls = getAuditCalls(env);
			const toolAudit = calls.find((c) => c[1] === "agent_tool_call");
			expect(toolAudit).toBeDefined();
			expect(toolAudit?.[3]).toContain("audited_tool");
		});

		it("audits shell commands", async () => {
			mockFetch
				.mockResolvedValueOnce(aiResponse("```bash\nls -la\n```"))
				.mockResolvedValueOnce(aiResponse("DONE"));

			const env = makeEnv();
			await runAgentLoop(env, makeSkill(), makeContainer(), "s-audit-shell");

			const calls = getAuditCalls(env);
			const shellAudit = calls.find((c) => c[1] === "agent_shell_command");
			expect(shellAudit).toBeDefined();
			expect(shellAudit?.[3]).toContain("ls -la");
		});

		it("audits model errors", async () => {
			mockFetch.mockResolvedValueOnce(aiErrorResponse(500, "Internal server error"));

			const env = makeEnv();
			await runAgentLoop(env, makeSkill(), makeContainer(), "s-audit-err");

			const calls = getAuditCalls(env);
			const errorAudit = calls.find((c) => c[1] === "agent_loop_model_error");
			expect(errorAudit).toBeDefined();
		});
	});

	// ------------------------------------------------------------------
	// 7. Loop guard (Invariant #11)
	// ------------------------------------------------------------------

	describe("loop guard (Invariant #11)", () => {
		it("respects maxIterations and returns max_iterations status", async () => {
			mockFetch.mockResolvedValue(aiResponse("```bash\necho loop\n```"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-max", {
				maxIterations: 3,
			});

			expect(result.status).toBe("max_iterations");
			expect(result.iterations).toBe(3);
			expect(mockFetch).toHaveBeenCalledTimes(3);
		});

		it("defaults to 15 max iterations", async () => {
			mockFetch.mockResolvedValue(aiResponse("```bash\necho loop\n```"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-default-max");

			expect(result.status).toBe("max_iterations");
			expect(result.iterations).toBe(15);
		});

		it("audits max_iterations event", async () => {
			mockFetch.mockResolvedValue(aiResponse("```bash\necho loop\n```"));

			const env = makeEnv();
			await runAgentLoop(env, makeSkill(), makeContainer(), "s-maxaudit", {
				maxIterations: 2,
			});

			const calls = getAuditCalls(env);
			const maxAudit = calls.find((c) => c[1] === "agent_loop_max_iterations");
			expect(maxAudit).toBeDefined();
		});
	});

	// ------------------------------------------------------------------
	// 8. Error handling
	// ------------------------------------------------------------------

	describe("error handling", () => {
		it("returns error status on model failure", async () => {
			mockFetch.mockResolvedValueOnce(aiErrorResponse(503, "Service unavailable"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-err");

			expect(result.status).toBe("error");
			expect(result.error).toContain("503");
			expect(result.iterations).toBe(0);
		});

		it("returns error status when model returns empty content", async () => {
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					choices: [{ message: { role: "assistant", content: null }, finish_reason: "stop" }],
				}),
			});

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-empty");

			expect(result.status).toBe("error");
			expect(result.error).toContain("empty response");
		});

		it("preserves last assistant text in output on error", async () => {
			mockFetch.mockResolvedValueOnce(aiResponse("Progress update.\n```bash\necho hi\n```"));
			mockFetch.mockResolvedValueOnce(aiErrorResponse(500, "Server error"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-partial");

			expect(result.status).toBe("error");
			expect(result.output).toContain("Progress update");
			expect(result.iterations).toBe(1);
		});

		it("returns error when fetch itself throws", async () => {
			mockFetch.mockRejectedValueOnce(new Error("Network failure"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-netfail");

			expect(result.status).toBe("error");
			expect(result.error).toContain("Network failure");
		});
	});

	// ------------------------------------------------------------------
	// 9. Multi-iteration loop
	// ------------------------------------------------------------------

	describe("multi-iteration loop", () => {
		it("runs multiple iterations: tool then shell then done", async () => {
			registerTool({
				name: "search",
				description: "Search",
				inputSchema: {} as never,
				handler: async () => ({ content: "search results here" }),
				requiresHitl: false,
				service: "test",
			});

			const container = makeContainer();

			mockFetch.mockResolvedValueOnce(
				aiResponse('```json\n{"tool": "search", "args": {"q": "test"}}\n```'),
			);
			mockFetch.mockResolvedValueOnce(aiResponse("```bash\necho processing\n```"));
			mockFetch.mockResolvedValueOnce(aiResponse("All tasks complete. DONE"));

			const result = await runAgentLoop(makeEnv(), makeSkill(), container, "s-multi");

			expect(result.status).toBe("completed");
			expect(result.iterations).toBe(3);
			expect(mockFetch).toHaveBeenCalledTimes(3);
			expect(container.runCommand).toHaveBeenCalledTimes(1);
		});
	});

	// ------------------------------------------------------------------
	// 10. System prompt construction
	// ------------------------------------------------------------------

	describe("system prompt", () => {
		it("includes skill prompt and instructions in system message", async () => {
			mockFetch.mockResolvedValueOnce(aiResponse("DONE"));

			await runAgentLoop(
				makeEnv(),
				makeSkill({ prompt: "You are the morning briefing assistant." }),
				makeContainer(),
				"s-prompt",
			);

			const body = JSON.parse(mockFetch.mock.calls[0][1].body);
			const systemMsg = body.messages.find((m: { role: string }) => m.role === "system");
			expect(systemMsg.content).toContain("You are the morning briefing assistant.");
			expect(systemMsg.content).toContain("DONE");
			expect(systemMsg.content).toContain("Instructions");
		});

		it("includes initial user message to begin briefing", async () => {
			mockFetch.mockResolvedValueOnce(aiResponse("DONE"));

			await runAgentLoop(makeEnv(), makeSkill(), makeContainer(), "s-usermsg");

			const body = JSON.parse(mockFetch.mock.calls[0][1].body);
			const userMsg = body.messages.find((m: { role: string }) => m.role === "user");
			expect(userMsg.content).toContain("Begin the briefing");
		});
	});
});
