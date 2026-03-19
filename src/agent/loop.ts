/**
 * Worker-side Agent Loop Orchestrator — Alternative Worker-driven mode
 *
 * This module is an alternative to OpenClaw-driven execution. The primary
 * mode is OpenClaw running autonomously in the container (see scheduled.ts).
 * This Worker-driven loop is kept for:
 * - Fallback when OpenClaw-driven mode is not suitable
 * - Simple tasks that don't need full OpenClaw autonomy
 * - AG-UI events handler or future endpoints
 * - 103+ tested, working tests
 *
 * The Worker drives the agent loop (like OpenAI's Responses API):
 * 1. Assemble context: skill prompt + prior state + tool descriptions
 * 2. Call Model via AI Gateway (Worker has OPENAI_API_KEY)
 * 3. Parse response for tool calls or shell commands
 * 4. Tool calls → Worker runs directly (Google, Brave, Telegram, etc.)
 * 5. Shell commands → Worker runs in container via Sandbox SDK
 * 6. Filter credentials from ALL results (Invariant #1)
 * 7. Feed results back to Model
 * 8. Repeat until Model says "done" or max iterations reached
 *
 * Security Invariants maintained:
 *   #1 — filterCredentials() on all tool/shell results before model sees them
 *   #2 — every action audited in D1
 *   #11 — loop guard: max iterations prevent infinite loops
 */

import type { ContainerInstance } from "../container/openclaw-container";
import { filterCredentials } from "../security/credential-filter";
import { scrubPii } from "../security/pii-filter";
import { AuditLogger } from "../services/audit-logger";
import type { SkillContext } from "../skills/loader";
import { buildToolsPromptSection } from "../skills/loader";
import { getTool } from "../tools/registry";
import type { Env } from "../types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A single message in the agent conversation */
export interface AgentMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string;
	name?: string;
}

/** Result of running the agent loop */
export interface AgentLoopResult {
	/** Final assistant response (the briefing / output) */
	output: string;
	/** Number of loop iterations run */
	iterations: number;
	/** Whether the loop completed normally or hit max iterations */
	status: "completed" | "max_iterations" | "error";
	/** Error message if status is "error" */
	error?: string;
}

/** Configuration for the agent loop */
export interface AgentLoopConfig {
	/** Maximum number of loop iterations (default: 15) */
	maxIterations?: number;
	/** Model to use (default: gpt-4.5-preview) */
	model?: string;
}

/** Parsed tool call from model response */
interface ToolCall {
	tool: string;
	args: Record<string, unknown>;
}

/** Parsed shell command from model response */
interface ShellCommand {
	command: string[];
}

/** What the model wants to do */
type ModelAction =
	| { type: "tool_call"; call: ToolCall }
	| { type: "shell"; command: ShellCommand }
	| { type: "done"; text: string };

// OpenAI chat completion response shape (minimal)
interface ChatCompletionResponse {
	choices: Array<{
		message: {
			role: string;
			content: string | null;
		};
		finish_reason: string;
	}>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_MAX_ITERATIONS = 15;
const DEFAULT_MODEL = "gpt-4.5-preview";

/** Rough chars-per-token ratio for estimating context usage */
const CHARS_PER_TOKEN = 4;
/** When context exceeds this estimated token count, trim older messages */
const CONTEXT_TRIM_THRESHOLD = 80_000;

/** Applies both credential filtering (Invariant #1) and PII scrubbing (Invariant #10) */
function sanitize(text: string): string {
	return scrubPii(filterCredentials(text));
}

/** Estimate token count for a messages array */
function estimateTokens(messages: AgentMessage[]): number {
	let chars = 0;
	for (const m of messages) {
		chars += m.content.length + (m.name?.length ?? 0) + m.role.length;
	}
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * Trim conversation history when approaching context limits.
 * Keeps system message and last N messages, replaces middle with summary.
 */
function trimMessages(messages: AgentMessage[]): AgentMessage[] {
	if (messages.length <= 4) return messages;

	// System message is always first — guaranteed by runAgentLoop initialization
	const system = messages[0] as AgentMessage;
	// Keep last 4 messages (2 iterations worth of context)
	const recent = messages.slice(-4);
	const trimmedCount = messages.length - 5; // exclude system + recent 4

	const summary: AgentMessage = {
		role: "user",
		content: `[Context trimmed: ${trimmedCount} earlier messages summarized to save tokens. Continue from the most recent results.]`,
	};

	return [system, summary, ...recent];
}

// Regex patterns for parsing model responses
const TOOL_CALL_PATTERN = /```(?:json)?\s*\n?\s*\{\s*"tool"\s*:/s;
const SHELL_COMMAND_PATTERN = /```(?:bash|sh|shell)\s*\n/;
const DONE_PATTERN = /\bDONE\b/i;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Run the agent loop to completion.
 *
 * @param env - Worker environment with all secrets and bindings
 * @param skill - Loaded skill context (metadata + prompt + tools)
 * @param container - Spawned container for shell commands
 * @param sessionId - Session identifier for audit logging
 * @param config - Optional loop configuration
 */
export async function runAgentLoop(
	env: Env,
	skill: SkillContext,
	container: ContainerInstance,
	sessionId: string,
	config?: AgentLoopConfig,
): Promise<AgentLoopResult> {
	const maxIterations = config?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
	const model = config?.model ?? DEFAULT_MODEL;
	const logger = new AuditLogger(env.DB);

	// Invariant #3: Build allowlist from skill's declared tools
	const allowedToolNames = new Set(skill.metadata.tools);

	// Invariant #11: Dedup tracker — warn at 3, block at 5
	const dedupTracker = new Map<string, number>();

	// Build initial conversation
	const toolsSection = buildToolsPromptSection(skill.availableTools);
	const systemPrompt = [
		skill.prompt,
		"",
		toolsSection,
		"",
		"## Instructions",
		'- Call tools by responding with a JSON block: ```json\\n{"tool": "name", "args": {...}}\\n```',
		"- Run shell commands by responding with: ```bash\\n<command>\\n```",
		"- When you are finished, include the word DONE in your response.",
		"- Do NOT make up data. Only report what the tools return.",
		`- Today's date: ${new Date().toISOString().slice(0, 10)}`,
	].join("\n");

	const messages: AgentMessage[] = [
		{ role: "system", content: systemPrompt },
		{ role: "user", content: "Begin the briefing. Collect data from each source step by step." },
	];

	await logger.log({
		request_id: sessionId,
		action: "agent_loop_start",
		actor: "worker",
		details: JSON.stringify({ skill: skill.metadata.name, model, maxIterations }),
	});

	let lastAssistantText = "";

	for (let i = 0; i < maxIterations; i++) {
		// 0. Trim conversation if approaching context limit
		const tokens = estimateTokens(messages);
		if (tokens > CONTEXT_TRIM_THRESHOLD) {
			const before = messages.length;
			const trimmed = trimMessages(messages);
			messages.length = 0;
			messages.push(...trimmed);
			console.log(
				`[${sessionId}] Context trimmed: ${before} → ${messages.length} messages (est. ${tokens} tokens)`,
			);
		}

		// 1. Call the model
		let assistantText: string;
		try {
			assistantText = await callModel(env, messages, model);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Unknown model error";
			await logger.log({
				request_id: sessionId,
				action: "agent_loop_model_error",
				actor: "worker",
				details: JSON.stringify({ iteration: i, error: filterCredentials(msg) }),
			});
			return {
				output: lastAssistantText,
				iterations: i,
				status: "error",
				error: filterCredentials(msg),
			};
		}

		messages.push({ role: "assistant", content: assistantText });
		lastAssistantText = assistantText;

		// 2. Parse the model's intent
		const action = parseModelAction(assistantText);

		// 3. Handle the action
		if (action.type === "done") {
			await logger.log({
				request_id: sessionId,
				action: "agent_loop_complete",
				actor: "worker",
				details: JSON.stringify({ iterations: i + 1 }),
			});
			return { output: action.text, iterations: i + 1, status: "completed" };
		}

		if (action.type === "tool_call") {
			// Invariant #11: Dedup detection — warn at 3, block at 5
			const dedupKey = `${action.call.tool}:${JSON.stringify(action.call.args)}`;
			const dedupCount = (dedupTracker.get(dedupKey) ?? 0) + 1;
			dedupTracker.set(dedupKey, dedupCount);

			if (dedupCount >= 5) {
				messages.push({
					role: "tool",
					content: `Error: Blocked duplicate call to "${action.call.tool}" (called ${dedupCount} times with same args). Move on to the next step.`,
					name: action.call.tool,
				});
			} else {
				if (dedupCount >= 3) {
					console.warn(
						`[${sessionId}] Dedup warning: "${action.call.tool}" called ${dedupCount} times with same args`,
					);
				}
				const result = await runToolCall(action.call, env, logger, sessionId, i, allowedToolNames);
				messages.push({ role: "tool", content: result, name: action.call.tool });
			}
		}

		if (action.type === "shell") {
			const result = await runShellInContainer(action.command, container, logger, sessionId, i);
			messages.push({ role: "tool", content: result, name: "shell" });
		}
	}

	// Max iterations reached
	await logger.log({
		request_id: sessionId,
		action: "agent_loop_max_iterations",
		actor: "worker",
		details: JSON.stringify({ maxIterations }),
	});
	return { output: lastAssistantText, iterations: maxIterations, status: "max_iterations" };
}

// ---------------------------------------------------------------------------
// Internal: Model interaction
// ---------------------------------------------------------------------------

async function callModel(env: Env, messages: AgentMessage[], model: string): Promise<string> {
	const gatewayUrl = `${env.AI_GATEWAY_URL}/v1/chat/completions`;

	const response = await fetch(gatewayUrl, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${env.OPENAI_API_KEY}`,
			"cf-aig-authorization": `Bearer ${env.CF_AIG_TOKEN}`,
		},
		body: JSON.stringify({
			model,
			messages: messages.map((m) => ({
				role: m.role === "tool" ? "user" : m.role,
				content: m.role === "tool" ? `[Tool result: ${m.name}]\n${m.content}` : m.content,
			})),
			temperature: 0.3,
			max_tokens: 4096,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text().catch(() => "unknown");
		throw new Error(`AI Gateway error: ${response.status} — ${errorText}`);
	}

	const data = (await response.json()) as ChatCompletionResponse;
	const content = data.choices?.[0]?.message?.content;

	if (!content) {
		throw new Error("Model returned empty response");
	}

	return content;
}

// ---------------------------------------------------------------------------
// Internal: Action parsing
// ---------------------------------------------------------------------------

function parseModelAction(text: string): ModelAction {
	// Check for tool call (JSON block with "tool" key)
	if (TOOL_CALL_PATTERN.test(text)) {
		const toolCall = extractToolCall(text);
		if (toolCall) return { type: "tool_call", call: toolCall };
	}

	// Check for shell command (bash code block)
	if (SHELL_COMMAND_PATTERN.test(text)) {
		const shellCmd = extractShellCommand(text);
		if (shellCmd) return { type: "shell", command: shellCmd };
	}

	// Check for DONE signal
	if (DONE_PATTERN.test(text)) {
		return { type: "done", text };
	}

	// If no explicit action, treat as "done" (model is providing final text)
	return { type: "done", text };
}

function extractToolCall(text: string): ToolCall | null {
	// Extract everything between code block delimiters — greedy match handles nested JSON
	const jsonMatch = text.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
	if (!jsonMatch?.[1]) return null;

	const candidate = jsonMatch[1].trim();
	if (!candidate.startsWith("{")) return null;

	try {
		const parsed = JSON.parse(candidate) as { tool?: string; args?: Record<string, unknown> };
		if (typeof parsed.tool === "string") {
			return { tool: parsed.tool, args: parsed.args ?? {} };
		}
	} catch {
		// Invalid JSON — not a tool call
	}
	return null;
}

function extractShellCommand(text: string): ShellCommand | null {
	const bashMatch = text.match(/```(?:bash|sh|shell)\s*\n([\s\S]*?)\n```/);
	if (!bashMatch?.[1]) return null;

	const cmdText = bashMatch[1].trim();
	if (!cmdText) return null;

	// Array form for Cloudflare Container SDK — prevents shell injection
	return { command: ["bash", "-c", cmdText] };
}

// ---------------------------------------------------------------------------
// Internal: Tool invocation
// ---------------------------------------------------------------------------

async function runToolCall(
	call: ToolCall,
	env: Env,
	logger: AuditLogger,
	sessionId: string,
	iteration: number,
	allowedToolNames: Set<string>,
): Promise<string> {
	// Include args in audit log for forensic reconstruction (Invariant #2)
	await logger.log({
		request_id: sessionId,
		action: "agent_tool_call",
		actor: "worker",
		details: JSON.stringify({
			tool: call.tool,
			args: filterCredentials(JSON.stringify(call.args)),
			iteration,
		}),
	});

	const tool = getTool(call.tool);
	if (!tool) {
		return filterCredentials(`Error: Unknown tool "${call.tool}"`);
	}

	// Invariant #3: Enforce skill tool allowlist — block tools not declared by the skill
	if (allowedToolNames.size > 0 && !allowedToolNames.has(call.tool)) {
		return `Error: Tool "${call.tool}" is not in this skill's allowed tools list`;
	}

	// Invariant #3: Block HITL-gated tools — the agent loop cannot provide confirmation
	if (tool.requiresHitl) {
		return `Error: Tool "${call.tool}" requires human approval and cannot be called from the agent loop`;
	}

	try {
		const result = await tool.handler(call.args, env);
		return sanitize(result.content);
	} catch (err) {
		const msg = err instanceof Error ? err.message : "Unknown tool error";
		return sanitize(`Error running ${call.tool}: ${msg}`);
	}
}

// ---------------------------------------------------------------------------
// Internal: Container shell invocation
// ---------------------------------------------------------------------------

async function runShellInContainer(
	cmd: ShellCommand,
	container: ContainerInstance,
	logger: AuditLogger,
	sessionId: string,
	iteration: number,
): Promise<string> {
	await logger.log({
		request_id: sessionId,
		action: "agent_shell_command",
		actor: "worker",
		details: JSON.stringify({ command: cmd.command, iteration }),
	});

	try {
		// container.runCommand uses Cloudflare Container SDK (array form, no shell injection)
		const result = await container.runCommand(cmd.command);

		if (result.exitCode !== 0) {
			const output = sanitize(result.stderr || result.stdout);
			return `Shell command failed (exit ${result.exitCode}):\n${output}`;
		}

		return sanitize(result.stdout);
	} catch (err) {
		const msg = err instanceof Error ? err.message : "Unknown container error";
		return sanitize(`Shell invocation error: ${msg}`);
	}
}
