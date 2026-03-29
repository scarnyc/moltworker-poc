import { z } from "zod";
import type { ConfirmationStatus } from "../security/confirmation-gate";

export const CheckConfirmationSchema = z.object({
	confirmation_id: z.string().regex(/^conf-[a-zA-Z0-9]+$/, "Invalid confirmation ID format"),
});

export type CheckConfirmationInput = z.infer<typeof CheckConfirmationSchema>;

export interface CheckConfirmationResult {
	status: ConfirmationStatus | "approved_pending_execution";
	tool_name: string;
	created_at: string;
	resolved_at: string | null;
	result?: unknown;
	tool_args?: Record<string, unknown>;
	message?: string;
}

const CONFIRMATION_TTL_MS = 5 * 60 * 1000; // 5 minutes

const VALID_STATUSES = new Set<ConfirmationStatus>(["pending", "approved", "denied", "expired"]);

export async function checkConfirmation(
	env: Record<string, unknown>,
	input: CheckConfirmationInput,
): Promise<CheckConfirmationResult> {
	const db = env.DB as D1Database | undefined;
	if (!db) {
		throw new Error("Confirmation system unavailable: D1 not configured");
	}

	const record = await db
		.prepare(
			"SELECT status, tool_name, tool_args, created_at, resolved_at, result FROM pending_confirmations WHERE id = ?",
		)
		.bind(input.confirmation_id)
		.first<{
			status: string;
			tool_name: string;
			tool_args: string;
			created_at: string;
			resolved_at: string | null;
			result: string | null;
		}>();

	if (!record) {
		throw new Error("Confirmation not found");
	}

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
		// Result already cached from in-window execution
		if (record.result) {
			let parsedResult: unknown;
			try {
				parsedResult = JSON.parse(record.result);
			} catch {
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

		// Approved after timeout — tool was never executed
		// Import and execute the tool via the registry
		const { getTool } = await import("./registry");
		const tool = getTool(record.tool_name);

		if (tool) {
			let parsedArgs: Record<string, unknown>;
			try {
				parsedArgs = JSON.parse(record.tool_args);
			} catch {
				parsedArgs = {};
			}

			try {
				const toolResult = await tool.handler(parsedArgs, env);
				// Cache the result for idempotent re-polling
				await db
					.prepare("UPDATE pending_confirmations SET result = ? WHERE id = ?")
					.bind(JSON.stringify(toolResult), input.confirmation_id)
					.run()
					.catch((err) =>
						console.warn("[check_confirmation] failed to cache deferred result", err),
					);

				return {
					status: "approved" as ConfirmationStatus,
					tool_name: record.tool_name,
					created_at: record.created_at,
					resolved_at: record.resolved_at,
					result:
						typeof toolResult.content === "string" ? JSON.parse(toolResult.content) : toolResult,
				};
			} catch (execErr) {
				console.error(
					`[check_confirmation] deferred execution failed for tool="${record.tool_name}"`,
					execErr,
				);
				// Return approved status with error info — don't throw
				return {
					status: "approved" as ConfirmationStatus,
					tool_name: record.tool_name,
					created_at: record.created_at,
					resolved_at: record.resolved_at,
					message: `Deferred execution failed: ${execErr instanceof Error ? execErr.message : "unknown error"}. Try calling ${record.tool_name} directly — the approval will be reused.`,
				};
			}
		}

		// Tool not found in registry — return guidance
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
