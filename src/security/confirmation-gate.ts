import { filterCredentials } from "./credential-filter";
import { scrubPii } from "./pii-filter";
import { DEFAULT_TOOL_POLICY } from "./tool-policy";

/** Escape Telegram Markdown v1 special characters in untrusted text. */
function escapeTelegramMarkdown(text: string): string {
	return text.replace(/[_*`\[\]]/g, "\\$&");
}

export interface ConfirmationRequest {
	toolName: string;
	args: Record<string, unknown>;
	requestId: string;
	sessionId: string;
}

/** Shared confirmation status type — single source of truth. */
export type ConfirmationStatus = "pending" | "approved" | "denied" | "expired";

export interface ConfirmationResult {
	status: ConfirmationStatus;
	confirmationId: string;
}

/**
 * Request human confirmation for a sensitive tool call via Telegram.
 *
 * 1. Generates a confirmation ID
 * 2. Inserts pending_confirmation in D1
 * 3. Sends Telegram message with Approve/Deny inline keyboard
 * 4. Returns pending status + confirmation ID
 *
 * The MCP handler can then poll for the decision via pollConfirmation().
 */
export async function requestConfirmation(
	env: Record<string, unknown>,
	request: ConfirmationRequest,
): Promise<ConfirmationResult> {
	const confirmationId = `conf-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
	const db = env.DB as D1Database;

	// Insert pending confirmation in D1
	try {
		await db
			.prepare(
				"INSERT INTO pending_confirmations (id, request_id, session_id, tool_name, tool_args, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.bind(
				confirmationId,
				request.requestId,
				request.sessionId,
				request.toolName,
				JSON.stringify(request.args),
				"pending",
				new Date().toISOString(),
			)
			.run();
	} catch (err) {
		console.error(
			`HITL: Failed to create pending confirmation for tool="${request.toolName}"`,
			err instanceof Error ? err.message : err,
		);
		throw new Error(
			`Confirmation system unavailable: ${err instanceof Error ? err.message : "D1 error"}`,
		);
	}

	// Format the confirmation message with OWASP category and data direction
	const policyEntry = DEFAULT_TOOL_POLICY[request.toolName];
	const owaspCategory = policyEntry?.owaspCategory ?? "uncategorized";
	const isWriteOp = owaspCategory.includes("write") || owaspCategory === "code-execution";

	const argsDisplay = Object.entries(request.args)
		.slice(0, 5) // Limit displayed args for readability
		.map(([k, v]) => {
			const raw = typeof v === "string" ? v.slice(0, 100) : JSON.stringify(v).slice(0, 100);
			const filtered = escapeTelegramMarkdown(scrubPii(filterCredentials(raw)));
			return `  ${escapeTelegramMarkdown(k)}: ${filtered}`;
		})
		.join("\n");

	const directionIcon = isWriteOp ? "\u270F\uFE0F WRITE" : "\uD83D\uDC41\uFE0F READ";
	const safeToolName = escapeTelegramMarkdown(request.toolName);
	const safeCategory = escapeTelegramMarkdown(owaspCategory);
	const message = `\u{1F510} *Agent requests approval*\n\n*Tool:* \`${safeToolName}\`\n*Category:* ${safeCategory}\n*Direction:* ${directionIcon}\n*Args:*\n${argsDisplay}`;

	// Send Telegram message with inline keyboard
	const botToken = env.TELEGRAM_BOT_TOKEN as string;
	const chatId = env.TELEGRAM_CHAT_ID as string;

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
						{ text: "\u2705 Approve", callback_data: `approve:${confirmationId}` },
						{ text: "\u274C Deny", callback_data: `deny:${confirmationId}` },
					],
				],
			},
		}),
	});
	if (!telegramRes.ok) {
		const errBody = await telegramRes.text().catch(() => "unknown");
		console.error(`HITL: Telegram sendMessage failed: ${telegramRes.status} — ${errBody}`);
		// Roll back pending confirmation since user won't see it
		try {
			await db.prepare("DELETE FROM pending_confirmations WHERE id = ?").bind(confirmationId).run();
		} catch (rollbackErr) {
			console.error(
				`HITL: Failed to roll back pending confirmation ${confirmationId}:`,
				rollbackErr instanceof Error ? rollbackErr.message : rollbackErr,
			);
		}
		throw new Error(`Failed to send Telegram confirmation: ${telegramRes.status}`);
	}

	return { status: "pending", confirmationId };
}

/**
 * Poll D1 for a confirmation decision.
 *
 * Returns current status: 'pending', 'approved', or 'denied'.
 * Throws if the confirmation ID does not exist.
 */
export async function pollConfirmation(
	env: Record<string, unknown>,
	confirmationId: string,
): Promise<{ status: ConfirmationStatus }> {
	const db = env.DB as D1Database;
	const record = await db
		.prepare("SELECT status, created_at FROM pending_confirmations WHERE id = ?")
		.bind(confirmationId)
		.first<{ status: string; created_at: string }>();

	if (!record) {
		throw new Error(`Confirmation ${confirmationId} not found`);
	}

	if (record.status === "pending") {
		const createdAt = new Date(record.created_at as string).getTime();
		const CONFIRMATION_TTL_MS = 5 * 60 * 1000; // 5 minutes
		if (Date.now() - createdAt > CONFIRMATION_TTL_MS) {
			try {
				await db
					.prepare(
						"UPDATE pending_confirmations SET status = 'expired', resolved_at = ? WHERE id = ?",
					)
					.bind(new Date().toISOString(), confirmationId)
					.run();
			} catch (err) {
				console.error(
					`HITL: Failed to expire confirmation ${confirmationId}:`,
					err instanceof Error ? err.message : err,
				);
			}
			return { status: "expired" as const };
		}
	}

	return { status: record.status as "pending" | "approved" | "denied" };
}
