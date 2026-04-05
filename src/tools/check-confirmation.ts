import { z } from "zod";
import { SpanAttr } from "../observability/attributes";
import { withSpan } from "../observability/tracer";
import type { ConfirmationStatus } from "../security/confirmation-gate";
import { filterCredentials } from "../security/credential-filter";
import { LoopGuard } from "../security/loop-guard";
import { scrubPii } from "../security/pii-filter";
import { scanToolResult } from "../security/prompt-injection";
import { SessionRateLimiter } from "../security/rate-limiter";
import { AuditLogger } from "../services/audit-logger";
import {
	type PlanExecutionOptions,
	type PlanStep,
	PlanStepSchema,
	executePlan,
} from "./action-plan";

export const CheckConfirmationSchema = z.object({
	confirmation_id: z.string().regex(/^conf-[a-zA-Z0-9]+$/, "Invalid confirmation ID format"),
});

export type CheckConfirmationInput = z.infer<typeof CheckConfirmationSchema>;

export interface CheckConfirmationResult {
	status: ConfirmationStatus;
	tool_name: string;
	created_at: string;
	resolved_at: string | null;
	result?: unknown;
	message?: string;
}

const CONFIRMATION_TTL_MS = 5 * 60 * 1000; // 5 minutes

const VALID_STATUSES = new Set<ConfirmationStatus>(["pending", "approved", "denied", "expired"]);

export async function checkConfirmation(
	env: Record<string, unknown>,
	input: CheckConfirmationInput,
): Promise<CheckConfirmationResult> {
	return withSpan(
		"hitl.confirmation.check",
		{ [SpanAttr.HITL_CONFIRMATION_ID]: input.confirmation_id },
		async (span) => {
			return _checkConfirmationInner(env, input, span);
		},
	);
}

async function _checkConfirmationInner(
	env: Record<string, unknown>,
	input: CheckConfirmationInput,
	span: import("@opentelemetry/api").Span,
): Promise<CheckConfirmationResult> {
	const db = env.DB as D1Database | undefined;
	if (!db) {
		throw new Error("Confirmation system unavailable: D1 not configured");
	}

	const record = await db
		.prepare(
			"SELECT status, tool_name, tool_args, created_at, resolved_at, result, plan_steps, session_id FROM pending_confirmations WHERE id = ?",
		)
		.bind(input.confirmation_id)
		.first<{
			status: string;
			tool_name: string;
			tool_args: string;
			created_at: string;
			resolved_at: string | null;
			result: string | null;
			plan_steps: string | null;
			session_id: string;
		}>();

	if (!record) {
		throw new Error("Confirmation not found");
	}
	span.setAttribute(SpanAttr.HITL_TOOL_NAME, record.tool_name);
	span.setAttribute(SpanAttr.HITL_STATUS, record.status);

	// Validate status against known values — fail-safe to "expired" for unknown
	if (!VALID_STATUSES.has(record.status as ConfirmationStatus)) {
		console.warn(
			`check-confirmation: unknown status "${record.status}" for confirmation — treating as expired`,
		);
		return {
			status: "expired",
			tool_name: record.tool_name,
			created_at: record.created_at,
			resolved_at: record.resolved_at,
		};
	}

	// Check TTL expiry for pending confirmations
	if (record.status === "pending") {
		const createdAt = new Date(record.created_at).getTime();
		if (Number.isNaN(createdAt) || Date.now() - createdAt > CONFIRMATION_TTL_MS) {
			return {
				status: "expired",
				tool_name: record.tool_name,
				created_at: record.created_at,
				resolved_at: null,
			};
		}
	}

	// Deferred execution: if approved, check for cached result or execute now
	if (record.status === "approved") {
		// Approval bundle (plan_steps present) — execute all steps sequentially
		if (record.plan_steps && !record.result) {
			let steps: PlanStep[];
			try {
				steps = z.array(PlanStepSchema).parse(JSON.parse(record.plan_steps));
			} catch {
				return {
					status: "approved" as ConfirmationStatus,
					tool_name: record.tool_name,
					created_at: record.created_at,
					resolved_at: record.resolved_at,
					message: "Plan execution failed: stored plan_steps are corrupted.",
				};
			}

			// Parse plan execution options from tool_args
			let planOptions: PlanExecutionOptions | undefined;
			try {
				const toolArgs = JSON.parse(record.tool_args) as {
					summary?: string;
					verifyAfter?: boolean;
					reportTo?: string;
				};
				if (toolArgs.verifyAfter || toolArgs.reportTo) {
					planOptions = {
						...(toolArgs.verifyAfter !== undefined && { verifyAfter: toolArgs.verifyAfter }),
						...(toolArgs.reportTo === "telegram" ? { reportTo: "telegram" as const } : {}),
					};
				}
			} catch (parseErr) {
				console.error(
					`[check_confirmation] corrupt tool_args for plan confirmation="${input.confirmation_id}": ${parseErr instanceof Error ? parseErr.message : String(parseErr)} — executing without verifyAfter/reportTo options`,
				);
			}

			const auditLogger = new AuditLogger(db);

			// Security deps for defense-in-depth (Invariants #9, #11)
			const sessionsDO = env.SESSIONS_DO as
				| {
						idFromName: (name: string) => unknown;
						get: (id: unknown) => { fetch: (req: Request) => Promise<Response> };
				  }
				| undefined;
			const planResult = await executePlan(
				steps,
				env,
				auditLogger,
				`plan-${input.confirmation_id}`,
				planOptions,
				{
					rateLimiter: new SessionRateLimiter(),
					loopGuard: new LoopGuard(),
					sessionId: record.session_id ?? "unknown",
					sessionsDO,
				},
			);

			// Sanitize + cache result for idempotent re-polling (Invariants #1, #10)
			const sanitized = scrubPii(filterCredentials(JSON.stringify(planResult)));
			await db
				.prepare("UPDATE pending_confirmations SET result = ? WHERE id = ?")
				.bind(sanitized, input.confirmation_id)
				.run()
				.catch((err) => console.error("[check_confirmation] failed to cache plan result", err));

			// Return sanitized result — not raw planResult (Invariant #1, #10)
			let sanitizedResult: unknown;
			try {
				sanitizedResult = JSON.parse(sanitized);
			} catch {
				sanitizedResult = sanitized;
			}

			return {
				status: "approved" as ConfirmationStatus,
				tool_name: record.tool_name,
				created_at: record.created_at,
				resolved_at: record.resolved_at,
				result: sanitizedResult,
			};
		}

		// Result already cached (sanitized — credential filter + PII scrub applied at cache time)
		if (record.result) {
			let parsedResult: unknown;
			try {
				parsedResult = JSON.parse(record.result);
			} catch (parseErr) {
				console.warn(
					`[check_confirmation] cached result is not valid JSON for confirmation="${input.confirmation_id}": ${parseErr instanceof Error ? parseErr.message : parseErr}`,
				);
				parsedResult = record.result;
			}
			return {
				status: "approved" as ConfirmationStatus,
				tool_name: record.tool_name,
				created_at: record.created_at,
				resolved_at: record.resolved_at,
				result: parsedResult,
			};
		}

		// Approved after timeout — tool was never executed. Deferred execution path.
		// Claim execution via D1 CAS to prevent duplicate runs when both OC poll
		// and webhook auto-execute race to this point concurrently.
		const claimed = await db
			.prepare(
				"UPDATE pending_confirmations SET result = 'executing' WHERE id = ? AND result IS NULL",
			)
			.bind(input.confirmation_id)
			.run();
		if (claimed.meta.changes === 0) {
			// Another caller already claimed — wait briefly for their result
			await new Promise((resolve) => setTimeout(resolve, 2_000));
			const fresh = await db
				.prepare("SELECT result FROM pending_confirmations WHERE id = ?")
				.bind(input.confirmation_id)
				.first<{ result: string | null }>();
			if (fresh?.result && fresh.result !== "executing") {
				let parsedResult: unknown;
				try {
					parsedResult = JSON.parse(fresh.result);
				} catch {
					parsedResult = fresh.result;
				}
				return {
					status: "approved" as ConfirmationStatus,
					tool_name: record.tool_name,
					created_at: record.created_at,
					resolved_at: record.resolved_at,
					result: parsedResult,
				};
			}
			// Still executing or failed — return status without result
			return {
				status: "approved" as ConfirmationStatus,
				tool_name: record.tool_name,
				created_at: record.created_at,
				resolved_at: record.resolved_at,
				message: "Deferred execution in progress by another caller.",
			};
		}

		const { getTool } = await import("./registry");
		const tool = getTool(record.tool_name);

		if (tool) {
			let parsedArgs: Record<string, unknown>;
			try {
				parsedArgs = JSON.parse(record.tool_args);
			} catch (parseErr) {
				console.error(
					`[check_confirmation] corrupt tool_args for confirmation="${input.confirmation_id}" tool="${record.tool_name}": ${parseErr instanceof Error ? parseErr.message : parseErr}`,
				);
				return {
					status: "approved" as ConfirmationStatus,
					tool_name: record.tool_name,
					created_at: record.created_at,
					resolved_at: record.resolved_at,
					message: `Deferred execution failed: stored arguments are corrupted. Call ${record.tool_name} directly — the approval will be reused.`,
				};
			}

			try {
				// Audit deferred execution (Invariant #2)
				const auditLogger = new AuditLogger(db);
				await auditLogger.log({
					request_id: `deferred-${input.confirmation_id}`,
					action: "deferred_tool_execution",
					actor: "sandbox",
					details: JSON.stringify({ tool: record.tool_name, args: parsedArgs }),
				});

				// Execute with timeout (Invariant #11)
				const DEFERRED_TIMEOUT_MS = 30_000;
				const timeoutPromise = new Promise<never>((_, reject) => {
					setTimeout(
						() => reject(new DOMException("Deferred tool timeout", "TimeoutError")),
						DEFERRED_TIMEOUT_MS,
					);
				});
				const toolResult = await Promise.race([tool.handler(parsedArgs, env), timeoutPromise]);

				// Apply security pipeline (Invariants #1, #10, #13)
				const resultStr = JSON.stringify(toolResult);
				const scanned = scanToolResult(
					typeof toolResult.content === "string" ? toolResult.content : resultStr,
					record.tool_name,
				);
				if (scanned.detected && scanned.confidence === "high") {
					console.error(
						`[check_confirmation] SECURITY: injection detected in deferred result for tool="${record.tool_name}" — quarantined`,
					);
					return {
						status: "approved" as ConfirmationStatus,
						tool_name: record.tool_name,
						created_at: record.created_at,
						resolved_at: record.resolved_at,
						message: `Deferred execution result quarantined: injection patterns detected. Call ${record.tool_name} directly for a clean execution path.`,
					};
				}
				const filtered = filterCredentials(resultStr);
				const sanitized = scrubPii(filtered);

				// Cache sanitized result for idempotent re-polling
				await db
					.prepare("UPDATE pending_confirmations SET result = ? WHERE id = ?")
					.bind(sanitized, input.confirmation_id)
					.run()
					.catch((err) =>
						console.error(
							"[check_confirmation] failed to cache deferred result — tool may re-execute on next poll",
							err,
						),
					);

				let parsedSanitized: unknown;
				try {
					parsedSanitized = JSON.parse(sanitized);
				} catch {
					parsedSanitized = sanitized;
				}

				return {
					status: "approved" as ConfirmationStatus,
					tool_name: record.tool_name,
					created_at: record.created_at,
					resolved_at: record.resolved_at,
					result: parsedSanitized,
				};
			} catch (execErr) {
				console.error(
					`[check_confirmation] deferred execution failed for tool="${record.tool_name}"`,
					execErr,
				);
				return {
					status: "approved" as ConfirmationStatus,
					tool_name: record.tool_name,
					created_at: record.created_at,
					resolved_at: record.resolved_at,
					message: `Deferred execution failed: ${execErr instanceof Error ? execErr.message : "unknown error"}. Try calling ${record.tool_name} directly — the approval will be reused.`,
				};
			}
		}

		// Tool not found in registry
		return {
			status: "approved" as ConfirmationStatus,
			tool_name: record.tool_name,
			created_at: record.created_at,
			resolved_at: record.resolved_at,
			message: `Approved but tool "${record.tool_name}" not found. Call it directly — the approval will be reused.`,
		};
	}

	return {
		status: record.status as ConfirmationStatus,
		tool_name: record.tool_name,
		created_at: record.created_at,
		resolved_at: record.resolved_at,
	};
}

export const checkConfirmationTool = {
	name: "check_confirmation",
	description:
		"Poll for HITL confirmation status. Use after receiving a pending_confirmation response to check if the user has approved or denied the action.",
	inputSchema: CheckConfirmationSchema,
	requiresHitl: false as const,
	credentialKey: undefined,

	async handler(args: unknown, env: Record<string, unknown>): Promise<{ content: string }> {
		const parsed = CheckConfirmationSchema.parse(args);
		const result = await checkConfirmation(env, parsed);
		return { content: JSON.stringify(result) };
	},
};
