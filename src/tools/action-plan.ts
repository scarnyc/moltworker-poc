import { z } from "zod";
import { filterCredentials } from "../security/credential-filter";
import { scrubPii } from "../security/pii-filter";
import { scanToolResult } from "../security/prompt-injection";
import { DEFAULT_TOOL_POLICY, evaluateToolPolicy } from "../security/tool-policy";
import { AuditLogger } from "../services/audit-logger";
import type { ActionReceipt } from "./registry";
import { getTool } from "./registry";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const PlanStepSchema = z.object({
	tool: z.string().min(1),
	args: z.record(z.unknown()),
});

export const ProposeActionPlanSchema = z.object({
	summary: z.string().min(1).max(500),
	steps: z.array(PlanStepSchema).min(1).max(5),
});

export type PlanStep = z.infer<typeof PlanStepSchema>;

// ---------------------------------------------------------------------------
// Plan validation
// ---------------------------------------------------------------------------

interface ValidationError {
	step: number;
	error: string;
}

export function validatePlanSteps(steps: PlanStep[]): ValidationError[] {
	const errors: ValidationError[] = [];
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i] ?? { tool: "", args: {} };

		// Tool must exist
		const tool = getTool(step.tool);
		if (!tool) {
			errors.push({ step: i, error: `Tool "${step.tool}" not found` });
			continue;
		}

		// Tool must not be deny-tier
		const policy = evaluateToolPolicy(DEFAULT_TOOL_POLICY, step.tool, step.args);
		if (policy === "deny") {
			errors.push({ step: i, error: `Tool "${step.tool}" is blocked by policy` });
			continue;
		}

		// Args must pass Zod validation
		try {
			tool.inputSchema.parse(step.args);
		} catch (err) {
			const msg =
				err instanceof z.ZodError ? err.issues.map((i) => i.message).join(", ") : "invalid args";
			errors.push({ step: i, error: `Invalid args for "${step.tool}": ${msg}` });
		}
	}
	return errors;
}

// ---------------------------------------------------------------------------
// Plan formatting for Telegram
// ---------------------------------------------------------------------------

export function formatPlanForTelegram(summary: string, steps: PlanStep[]): string {
	const stepLines = steps.map((s, i) => {
		const argsPreview = Object.entries(s.args)
			.slice(0, 3)
			.map(([k, v]) => {
				const raw = typeof v === "string" ? v.slice(0, 60) : JSON.stringify(v).slice(0, 60);
				return `${k}=${scrubPii(filterCredentials(raw))}`;
			})
			.join(", ");
		return `${i + 1}. \`${s.tool}\` — ${argsPreview}`;
	});

	return `\u{1F4CB} *Action Plan* (${steps.length} steps)\n\n${summary}\n\n${stepLines.join("\n")}`;
}

// ---------------------------------------------------------------------------
// Plan execution (called after approval)
// ---------------------------------------------------------------------------

export interface PlanStepResult {
	step: number;
	tool: string;
	status: "success" | "failed" | "skipped";
	receipt?: ActionReceipt;
	error?: string;
}

export interface PlanExecutionResult {
	steps: PlanStepResult[];
	summary: string;
}

const STEP_TIMEOUT_MS = 30_000;

export async function executePlan(
	steps: PlanStep[],
	env: Record<string, unknown>,
	auditLogger: AuditLogger,
	requestId: string,
): Promise<PlanExecutionResult> {
	const results: PlanStepResult[] = [];
	let stopExecution = false;

	for (let i = 0; i < steps.length; i++) {
		const step = steps[i] ?? { tool: "", args: {} };

		if (stopExecution) {
			results.push({ step: i, tool: step.tool, status: "skipped" });
			continue;
		}

		const tool = getTool(step.tool);
		if (!tool) {
			results.push({ step: i, tool: step.tool, status: "failed", error: "Tool not found" });
			stopExecution = true;
			continue;
		}

		// Audit each step (Invariant #2)
		await auditLogger.logBestEffort({
			request_id: requestId,
			action: "plan_step_execute",
			actor: "sandbox",
			details: JSON.stringify({ step: i, tool: step.tool, args: step.args }),
		});

		try {
			// Execute with timeout (Invariant #11)
			const timeoutPromise = new Promise<never>((_, reject) => {
				setTimeout(
					() => reject(new DOMException("Plan step timeout", "TimeoutError")),
					STEP_TIMEOUT_MS,
				);
			});
			const toolResult = await Promise.race([tool.handler(step.args, env), timeoutPromise]);

			// Security pipeline per-step (Invariants #1, #10, #13)
			if (typeof toolResult.content === "string") {
				const scanned = scanToolResult(toolResult.content, step.tool);
				if (scanned.detected && scanned.confidence === "high") {
					results.push({
						step: i,
						tool: step.tool,
						status: "failed",
						error: "Result quarantined: injection detected",
					});
					stopExecution = true;
					continue;
				}
			}

			results.push({
				step: i,
				tool: step.tool,
				status: "success",
				receipt: toolResult.receipt,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			results.push({
				step: i,
				tool: step.tool,
				status: "failed",
				error: filterCredentials(msg),
			});
			stopExecution = true;
		}
	}

	const succeeded = results.filter((r) => r.status === "success").length;
	const summary = `Plan ${succeeded === steps.length ? "complete" : "partial"} (${succeeded}/${steps.length} steps succeeded)`;

	return { steps: results, summary };
}

// ---------------------------------------------------------------------------
// Tool handler
// ---------------------------------------------------------------------------

async function proposeActionPlanHandler(
	args: z.infer<typeof ProposeActionPlanSchema>,
	env: Record<string, unknown>,
): Promise<{ content: string }> {
	const input = ProposeActionPlanSchema.parse(args);

	// 1. Validate all steps
	const errors = validatePlanSteps(input.steps);
	if (errors.length > 0) {
		return {
			content: JSON.stringify({
				status: "validation_failed",
				errors,
				message: "Fix the errors above and resubmit the plan.",
			}),
		};
	}

	const db = env.DB as D1Database | undefined;
	if (!db) {
		throw new Error("Action plan requires D1 database");
	}

	// 2. Create confirmation with plan_steps
	const confirmationId = `conf-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
	const requestId = `plan-${confirmationId}`;
	const sessionId = (env._sessionId as string) ?? "unknown";

	await db
		.prepare(
			"INSERT INTO pending_confirmations (id, request_id, session_id, tool_name, tool_args, status, created_at, plan_steps) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		)
		.bind(
			confirmationId,
			requestId,
			sessionId,
			"propose_action_plan",
			JSON.stringify({ summary: input.summary }),
			"pending",
			new Date().toISOString(),
			JSON.stringify(input.steps),
		)
		.run();

	// 3. Send Telegram message with plan summary + Approve/Deny buttons
	const botToken = env.TELEGRAM_BOT_TOKEN as string;
	const chatId = env.TELEGRAM_CHAT_ID as string;
	const message = formatPlanForTelegram(input.summary, input.steps);

	const telegramRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			chat_id: chatId,
			text: message,
			parse_mode: "Markdown",
			reply_markup: {
				inline_keyboard: [
					[
						{ text: "\u2705 Approve All", callback_data: `approve:${confirmationId}` },
						{ text: "\u274C Deny", callback_data: `deny:${confirmationId}` },
					],
				],
			},
		}),
	});

	if (!telegramRes.ok) {
		// Roll back
		await db
			.prepare("DELETE FROM pending_confirmations WHERE id = ?")
			.bind(confirmationId)
			.run()
			.catch(() => {});
		throw new Error(`Failed to send plan to Telegram: ${telegramRes.status}`);
	}

	return {
		content: JSON.stringify({
			status: "pending_confirmation",
			confirmationId,
			stepsCount: input.steps.length,
			message: `Plan sent for approval (${input.steps.length} steps). Use check_confirmation to poll for result.`,
		}),
	};
}

export const proposeActionPlanTool = {
	name: "propose_action_plan",
	description:
		"Propose a multi-step action plan for approval. Bundles multiple tool calls into a single confirmation. Max 5 steps. Use check_confirmation to poll for approval, then the plan executes automatically.",
	inputSchema: ProposeActionPlanSchema,
	requiresHitl: false as const, // The tool itself handles HITL internally
	credentialKey: undefined,
	handler: proposeActionPlanHandler,
};
