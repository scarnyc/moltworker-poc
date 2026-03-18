export interface ConfirmationRequest {
	toolName: string;
	args: Record<string, unknown>;
	requestId: string;
	sessionId: string;
}

export interface ConfirmationResult {
	status: "pending" | "approved" | "denied" | "timeout";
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
	const confirmationId = `conf-${crypto.randomUUID().slice(0, 8)}`;
	const db = env.DB as D1Database;

	// Insert pending confirmation in D1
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

	// Format the confirmation message
	const argsDisplay = Object.entries(request.args)
		.map(([k, v]) => `  ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
		.join("\n");

	const message = `\u{1F510} *Agent requests approval*\n\n*Tool:* \`${request.toolName}\`\n*Args:*\n${argsDisplay}`;

	// Send Telegram message with inline keyboard
	const botToken = env.TELEGRAM_BOT_TOKEN as string;
	const chatId = env.TELEGRAM_CHAT_ID as string;

	await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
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
): Promise<{ status: "pending" | "approved" | "denied" }> {
	const db = env.DB as D1Database;
	const record = await db
		.prepare("SELECT status FROM pending_confirmations WHERE id = ?")
		.bind(confirmationId)
		.first<{ status: string }>();

	if (!record) {
		throw new Error(`Confirmation ${confirmationId} not found`);
	}

	return { status: record.status as "pending" | "approved" | "denied" };
}
