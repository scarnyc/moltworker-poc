import { z } from "zod";
import type { ConfirmationStatus } from "../security/confirmation-gate";

export const CheckConfirmationSchema = z.object({
	confirmation_id: z.string().regex(/^conf-[a-zA-Z0-9]+$/, "Invalid confirmation ID format"),
});

export type CheckConfirmationInput = z.infer<typeof CheckConfirmationSchema>;

export interface CheckConfirmationResult {
	status: ConfirmationStatus;
	tool_name: string;
	created_at: string;
	resolved_at: string | null;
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
			"SELECT status, tool_name, created_at, resolved_at FROM pending_confirmations WHERE id = ?",
		)
		.bind(input.confirmation_id)
		.first<{ status: string; tool_name: string; created_at: string; resolved_at: string | null }>();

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
