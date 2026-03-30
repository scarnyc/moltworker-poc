import { z } from "zod";
import { filterCredentials } from "../security/credential-filter";
import type { LoopGuard, LoopGuardResult } from "../security/loop-guard";
import { validateEgressUrl } from "../security/network-policy";
import { scrubPii } from "../security/pii-filter";
import { scanToolResult } from "../security/prompt-injection";
import type { SessionRateLimiter } from "../security/rate-limiter";
import { DEFAULT_TOOL_POLICY, evaluateToolPolicy } from "../security/tool-policy";
import type { AuditLogger } from "../services/audit-logger";
import { DEFAULT_TOOL_BUDGETS } from "../session/types";
import type { ActionReceipt } from "./registry";
import { getTool } from "./registry";
import { splitAndSend } from "./telegram";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const PlanStepSchema = z.object({
	tool: z.string().min(1),
	args: z.record(z.unknown()),
});

export const ProposeActionPlanSchema = z.object({
	summary: z.string().min(1).max(500),
	steps: z.array(PlanStepSchema).min(1).max(5),
	verifyAfter: z.boolean().optional(),
	reportTo: z.enum(["telegram"]).optional(),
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

export interface PlanExecutionOptions {
	verifyAfter?: boolean;
	reportTo?: "telegram";
}

/** Security dependencies injected into executePlan for defense-in-depth (Invariants #9, #11). */
export interface PlanSecurityDeps {
	rateLimiter?: SessionRateLimiter;
	loopGuard?: LoopGuard;
	sessionId?: string;
	/** SessionDO namespace for budget check/consume. If absent, budget checks are skipped. */
	sessionsDO?: {
		idFromName: (name: string) => unknown;
		get: (id: unknown) => { fetch: (req: Request) => Promise<Response> };
	};
}

const STEP_TIMEOUT_MS = 30_000;
const VERIFY_TIMEOUT_MS = 10_000;

export async function executePlan(
	steps: PlanStep[],
	env: Record<string, unknown>,
	auditLogger: AuditLogger,
	requestId: string,
	options?: PlanExecutionOptions,
	security?: PlanSecurityDeps,
): Promise<PlanExecutionResult> {
	const results: PlanStepResult[] = [];
	let stopExecution = false;
	const sessionId = security?.sessionId ?? "unknown";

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

		// Rate limiter check (Invariant #9 — defense-in-depth)
		if (security?.rateLimiter) {
			const rateResult = security.rateLimiter.check(sessionId);
			if (!rateResult.allowed) {
				results.push({
					step: i,
					tool: step.tool,
					status: "failed",
					error: `Rate limited (retry after ${rateResult.retryAfterMs ?? 0}ms)`,
				});
				stopExecution = true;
				continue;
			}
		}

		// Loop guard check (Invariant #11 — defense-in-depth)
		if (security?.loopGuard) {
			try {
				const loopResult: LoopGuardResult = await security.loopGuard.check(
					sessionId,
					step.tool,
					step.args,
				);
				if (loopResult === "block") {
					results.push({
						step: i,
						tool: step.tool,
						status: "failed",
						error: "Blocked by loop guard (repeated identical call)",
					});
					stopExecution = true;
					continue;
				}
			} catch (loopErr) {
				console.warn(
					`[action-plan] loop guard check failed for step ${i}: ${loopErr instanceof Error ? loopErr.message : String(loopErr)}`,
				);
			}
		}

		// Per-session budget check for write tools (defense-in-depth)
		const budgetLimit = DEFAULT_TOOL_BUDGETS[step.tool];
		if (budgetLimit != null && security?.sessionsDO && sessionId !== "unknown") {
			try {
				const chatId = sessionId.startsWith("tg-")
					? sessionId.split("-").slice(1, -1).join("-")
					: sessionId;
				const doId = security.sessionsDO.idFromName(chatId);
				const doStub = security.sessionsDO.get(doId);
				const budgetRes = await doStub.fetch(
					new Request("https://do/rpc", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							method: "checkBudget",
							params: { sessionId, toolName: step.tool, budgetLimit },
						}),
					}),
				);
				const budgetCheck = (await budgetRes.json()) as {
					allowed: boolean;
					remaining: number;
				};
				if (!budgetCheck.allowed) {
					results.push({
						step: i,
						tool: step.tool,
						status: "failed",
						error: `Budget exhausted for ${step.tool} (limit: ${budgetLimit})`,
					});
					stopExecution = true;
					continue;
				}
			} catch (budgetErr) {
				// Fail-closed for write tools (same as mcp-server.ts)
				console.error(
					`[action-plan] budget check failed for step ${i} (${step.tool}): ${budgetErr instanceof Error ? budgetErr.message : String(budgetErr)}`,
				);
				results.push({
					step: i,
					tool: step.tool,
					status: "failed",
					error: "Budget system unavailable — write tool blocked for safety",
				});
				stopExecution = true;
				continue;
			}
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
				// Per-step credential filter + PII scrub (Invariants #1, #10)
				// Matches mcp-server.ts pipeline — CLAUDE.md: "Deferred path MUST apply the same security pipeline"
				toolResult.content = scrubPii(filterCredentials(toolResult.content));
			} else {
				console.warn(
					`[action-plan] injection scan skipped for step ${i} (${step.tool}) — content is ${typeof toolResult.content}`,
				);
			}

			// Sanitize receipt fields that come from external APIs (defense-in-depth)
			if (toolResult.receipt?.verificationNote) {
				toolResult.receipt.verificationNote = filterCredentials(
					toolResult.receipt.verificationNote,
				);
			}

			results.push({
				step: i,
				tool: step.tool,
				status: "success",
				receipt: toolResult.receipt,
			});

			// Budget consumption after success (defense-in-depth)
			if (budgetLimit != null && security?.sessionsDO && sessionId !== "unknown") {
				try {
					const chatId = sessionId.startsWith("tg-")
						? sessionId.split("-").slice(1, -1).join("-")
						: sessionId;
					const doId = security.sessionsDO.idFromName(chatId);
					const doStub = security.sessionsDO.get(doId);
					await doStub.fetch(
						new Request("https://do/rpc", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								method: "consumeBudget",
								params: { sessionId, toolName: step.tool, budgetLimit },
							}),
						}),
					);
				} catch (consumeErr) {
					console.error(
						`[action-plan] budget consume failed for step ${i} (${step.tool}): ${consumeErr instanceof Error ? consumeErr.message : String(consumeErr)}`,
					);
				}
			}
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

	// Verification phase — re-check unverified receipts (best-effort)
	if (options?.verifyAfter) {
		await verifyReceipts(results, env);
	}

	const succeeded = results.filter((r) => r.status === "success").length;
	const summary = `Plan ${succeeded === steps.length ? "complete" : "partial"} (${succeeded}/${steps.length} steps succeeded)`;

	// Reporting phase — send summary to Telegram
	if (options?.reportTo === "telegram") {
		await sendPlanReport(results, summary, env).catch((err) =>
			console.error(`[action-plan] report to telegram failed: ${err}`),
		);
	}

	return { steps: results, summary };
}

// ---------------------------------------------------------------------------
// Verification — re-check unverified Jira receipts
// ---------------------------------------------------------------------------

/** @internal Exported for testing */
export async function verifyReceipts(
	results: PlanStepResult[],
	env: Record<string, unknown>,
): Promise<void> {
	const domain = env.ATLASSIAN_DOMAIN as string | undefined;
	const email = env.ATLASSIAN_EMAIL as string | undefined;
	const token = env.ATLASSIAN_API_TOKEN as string | undefined;

	if (!domain || !email || !token) return; // No Jira credentials — skip verification

	// Domain format guard — same pattern as jiraBaseUrl() in jira.ts (Invariant #8)
	if (!/^[a-zA-Z0-9-]+\.atlassian\.net$/.test(domain)) {
		console.warn(`[action-plan] verifyReceipts: invalid ATLASSIAN_DOMAIN "${domain}" — skipping`);
		return;
	}

	for (const result of results) {
		if (result.status !== "success") continue;
		if (!result.receipt) continue;
		if (result.receipt.verified) continue;
		if (!result.receipt.resourceId) continue;

		// Only verify Jira tools (identified by resourceUrl containing atlassian.net)
		const isJira =
			result.receipt.resourceUrl?.includes("atlassian.net") || result.tool.includes("jira");
		if (!isJira) continue;

		try {
			const issueKey = result.receipt.resourceId;
			const url = `https://${domain}/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=status,parent,labels`;
			validateEgressUrl(url);

			const encoded = btoa(`${email}:${token}`);
			const timeoutPromise = new Promise<never>((_, reject) => {
				setTimeout(
					() => reject(new DOMException("Verify timeout", "TimeoutError")),
					VERIFY_TIMEOUT_MS,
				);
			});

			const res = await Promise.race([
				fetch(url, {
					headers: {
						Authorization: `Basic ${encoded}`,
						Accept: "application/json",
					},
				}),
				timeoutPromise,
			]);

			if (res.ok) {
				const data = (await res.json()) as {
					fields?: {
						status?: { name?: string };
						parent?: { key?: string };
						labels?: string[];
					};
				};
				const status = data.fields?.status?.name;
				const parent = data.fields?.parent?.key;
				const labels = data.fields?.labels;
				const notes: string[] = [];
				if (status) notes.push(`status ${status}`);
				if (parent) notes.push(`epic ${parent}`);
				if (labels && labels.length > 0) notes.push(`labels ${labels.join(",")}`);

				result.receipt = {
					...result.receipt,
					verified: true,
					verificationNote: notes.length > 0 ? notes.join(", ") : "verified",
				};
			}
			// If not ok, keep original receipt — best-effort
		} catch (verifyErr) {
			console.warn(
				`[action-plan] verifyReceipts: failed for ${result.tool} (${result.receipt?.resourceId ?? "unknown"}): ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
			);
		}
	}
}

// ---------------------------------------------------------------------------
// Reporting — send plan execution summary to Telegram
// ---------------------------------------------------------------------------

/** @internal Exported for testing */
export function formatPlanReport(results: PlanStepResult[], summary: string): string {
	const lines = results.map((r) => {
		const num = r.step + 1;
		if (r.status === "success") {
			const id = r.receipt?.resourceId ?? "";
			const verified = r.receipt?.verified ? "verified" : "unverified";
			const note = r.receipt?.verificationNote ? `: ${r.receipt.verificationNote}` : "";
			const idPart = id ? ` \u2192 ${id}` : "";
			return `${num}. \u2705 ${r.tool}${idPart} [${verified}${note}]`;
		}
		if (r.status === "failed") {
			const errMsg = r.error ?? "unknown error";
			return `${num}. \u274C ${r.tool} \u2192 ${errMsg}`;
		}
		return `${num}. \u23ED ${r.tool} \u2192 skipped`;
	});
	return `${summary}:\n${lines.join("\n")}`;
}

async function sendPlanReport(
	results: PlanStepResult[],
	summary: string,
	env: Record<string, unknown>,
): Promise<void> {
	const botToken = env.TELEGRAM_BOT_TOKEN as string | undefined;
	const chatId = env.TELEGRAM_CHAT_ID as string | undefined;
	if (!botToken || !chatId) {
		console.warn(
			"[action-plan] sendPlanReport: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID missing — report skipped",
		);
		return;
	}

	const text = formatPlanReport(results, summary);
	await splitAndSend({ text }, { TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_CHAT_ID: chatId });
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
			JSON.stringify({
				summary: input.summary,
				...(input.verifyAfter !== undefined && { verifyAfter: input.verifyAfter }),
				...(input.reportTo !== undefined && { reportTo: input.reportTo }),
			}),
			"pending",
			new Date().toISOString(),
			JSON.stringify(input.steps),
		)
		.run();

	// 3. Send Telegram message with plan summary + Approve/Deny buttons
	const botToken = env.TELEGRAM_BOT_TOKEN as string;
	const chatId = env.TELEGRAM_CHAT_ID as string;
	const message = formatPlanForTelegram(input.summary, input.steps);

	const telegramUrl = `https://api.telegram.org/bot${botToken}/sendMessage`;
	validateEgressUrl(telegramUrl); // Invariant #8 — SSRF defense-in-depth
	const telegramRes = await fetch(telegramUrl, {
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
			.catch((rollbackErr) => {
				console.error(
					`[action-plan] CRITICAL: failed to rollback confirmation ${confirmationId} after Telegram send failure: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
				);
			});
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
