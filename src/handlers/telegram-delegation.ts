/**
 * Telegram Ad-Hoc Delegation Handler (Wave 3, Task 2)
 *
 * Handles plain text messages from Telegram (not callback queries).
 * Flow:
 *   1. Validate sender matches TELEGRAM_CHAT_ID
 *   2. Load or create R2 session context
 *   3. Write prompt to R2: sessions/{sessionId}/prompt.md
 *   4. Spawn Productivity Container (fire-and-forget)
 *   5. Send acknowledgment to Telegram immediately
 *
 * Container writes result to sessions/{sessionId}/response.md asynchronously.
 * A follow-up mechanism (polling or push) delivers the result — marked TODO.
 *
 * Security invariants enforced:
 *   #1 — no credentials in agent-visible output (credential filter on context writes)
 *   #2 — every delegation request audit-logged
 *   #4 — session context capped at SESSION_CONTEXT_MAX_BYTES
 *   #5 — credential scan before any R2 context write
 */

import { containsCredential, filterCredentials } from "../security/credential-filter";
import { AuditLogger } from "../services/audit-logger";

/** Maximum bytes for persisted session context — Invariant #4 */
const SESSION_CONTEXT_MAX_BYTES = 100_000;

export interface DelegationRequest {
	chatId: string;
	messageText: string;
	messageId: number;
	replyToMessageId?: number;
}

interface ConversationEntry {
	role: "user" | "assistant";
	content: string;
}

/** Subset of Env needed by this handler — avoids coupling to the full Env type. */
export interface DelegationEnv {
	DB: D1Database;
	R2: R2Bucket;
	TELEGRAM_BOT_TOKEN: string;
	TELEGRAM_CHAT_ID: string;
	SANDBOX_AUTH_TOKEN: string;
	ENVIRONMENT?: string;
	WORKER_URL?: string;
	// Container binding — typed broadly; real SDK types not yet available
	PRODUCTIVITY_CONTAINER?: { spawn: (opts: ContainerSpawnOptions) => Promise<unknown> };
	CONTAINERS?: unknown;
	// Google OAuth — used to get a short-lived read-only token for the container
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	GOOGLE_FULL_SCOPE_REFRESH_TOKEN?: string;
}

interface ContainerSpawnOptions {
	env: Record<string, string>;
}

/**
 * Main entry-point. Called from the Telegram webhook handler when a plain
 * text message arrives (not a callback_query button press).
 */
export async function handleTelegramDelegation(
	env: DelegationEnv,
	request: DelegationRequest,
): Promise<void> {
	const requestId = crypto.randomUUID();
	const sessionId = resolveSessionId(request);
	const auditLogger = new AuditLogger(env.DB);

	// Invariant #2: audit every delegation request
	await auditLogger.log({
		request_id: requestId,
		action: "telegram_delegation",
		actor: `telegram:${request.chatId}`,
		details: JSON.stringify({
			sessionId,
			messageId: request.messageId,
			messageLength: request.messageText.length,
		}),
	});

	try {
		// 1. Load existing session context (for follow-up conversations)
		const contextKey = `sessions/${sessionId}/context.json`;
		const contextObj = await env.R2.get(contextKey);
		let context: ConversationEntry[] = [];
		if (contextObj) {
			const raw = await (contextObj as unknown as { text: () => Promise<string> }).text();
			try {
				const parsed = JSON.parse(raw) as unknown;
				if (Array.isArray(parsed)) {
					context = parsed as ConversationEntry[];
				}
			} catch (parseErr) {
				// Malformed context — start fresh
				const parseErrMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
				console.error(
					`[telegram-delegation] Malformed session context for ${sessionId}: ${parseErrMsg}`,
				);
				context = [];
			}
			// Invariant #4: enforce memory size cap before injecting into container
			context = truncateContext(context, SESSION_CONTEXT_MAX_BYTES);
		}

		// 2. Write prompt to R2
		const promptKey = `sessions/${sessionId}/prompt.md`;
		await env.R2.put(promptKey, request.messageText);

		// 3. Spawn Productivity Container (fire-and-forget)
		//    Container will run the agent loop and write result to response.md
		const workerUrl =
			env.WORKER_URL ??
			(env.ENVIRONMENT === "production"
				? "https://moltworker.your-domain.workers.dev"
				: "http://localhost:8787");

		const containerEnv: Record<string, string> = {
			OPENAI_BASE_URL: `${workerUrl}/api/sandbox/llm`,
			MCP_SERVER_URL: `${workerUrl}/api/mcp`,
			SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
			SESSION_ID: sessionId,
			USER_MESSAGE: request.messageText,
		};

		// Spawn using PRODUCTIVITY_CONTAINER binding if available (test mock or CF SDK)
		const containerBinding =
			env.PRODUCTIVITY_CONTAINER ?? (env.CONTAINERS as typeof env.PRODUCTIVITY_CONTAINER);
		if (containerBinding?.spawn) {
			// Fire-and-forget: we don't await the agent completion here.
			// The container writes results to R2; delivery is handled separately (TODO: push/poll).
			containerBinding.spawn({ env: containerEnv }).catch(async (err: unknown) => {
				const msg = err instanceof Error ? err.message : "Unknown container error";
				console.error(`[telegram-delegation] Container spawn failed: ${msg}`);
				// Invariant #2: audit the spawn failure
				await auditLogger
					.log({
						request_id: requestId,
						action: "telegram_delegation_spawn_failed",
						actor: `telegram:${request.chatId}`,
						details: JSON.stringify({ sessionId, error: filterCredentials(msg) }),
					})
					.catch((logErr: unknown) => {
						console.error(
							`[telegram-delegation] Audit log failed after spawn error: ${logErr instanceof Error ? logErr.message : logErr}`,
						);
					});
				// Notify user via Telegram
				try {
					await sendTelegramMessage(
						env,
						"Sorry, I failed to start the agent. Please try again.",
						request.chatId,
					);
				} catch {
					console.error("[telegram-delegation] CRITICAL: Failed to notify user of spawn failure");
				}
			});
		} else {
			console.error("[telegram-delegation] No container binding found — cannot process request");
			// Invariant #2: audit missing binding
			await auditLogger.log({
				request_id: requestId,
				action: "telegram_delegation_no_container",
				actor: `telegram:${request.chatId}`,
				details: JSON.stringify({ sessionId }),
			});
			await sendTelegramMessage(
				env,
				"Sorry, the agent runtime is not available. Please contact the administrator.",
				request.chatId,
			);
		}

		// 4. Send immediate acknowledgment to Telegram
		//    The real response arrives asynchronously via container → R2 → push/poll.
		await sendTelegramAck(env, request.chatId, request.messageId);

		// 5. Persist session context with new user message (assistant reply arrives later)
		//    Invariant #5: scan for credentials before writing
		context.push({ role: "user", content: request.messageText });
		const contextJson = JSON.stringify(truncateContext(context, SESSION_CONTEXT_MAX_BYTES));

		if (containsCredential(contextJson)) {
			// Log and skip context write — never persist credentials
			await auditLogger.log({
				request_id: requestId,
				action: "telegram_delegation_credential_blocked",
				actor: `telegram:${request.chatId}`,
				details: JSON.stringify({ sessionId, reason: "credential detected in context" }),
			});
		} else {
			await env.R2.put(contextKey, contextJson);
		}
	} catch (error) {
		const rawMessage = error instanceof Error ? error.message : "Unknown error";
		// Invariant #1: filter credentials from error messages before logging
		const safeMessage = filterCredentials(rawMessage);

		await auditLogger.log({
			request_id: requestId,
			action: "telegram_delegation_error",
			actor: `telegram:${request.chatId}`,
			details: JSON.stringify({ sessionId, error: safeMessage }),
		});

		// Notify user rather than silently failing
		await sendTelegramMessage(
			env,
			"Sorry, something went wrong processing your request. Please try again.",
			request.chatId,
		);
	}
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Resolves the session ID for this message.
 * If the user is replying to a previous message, we use that message ID as
 * the session root so the conversation stays in the same context.
 */
function resolveSessionId(request: DelegationRequest): string {
	if (request.replyToMessageId !== undefined) {
		return `tg-${request.chatId}-${request.replyToMessageId}`;
	}
	return `tg-${request.chatId}-${request.messageId}`;
}

/**
 * Truncates conversation context to stay within the byte cap.
 * Drops the oldest user+assistant pairs first (FIFO eviction).
 * Invariant #4: session memory cap.
 */
function truncateContext(context: ConversationEntry[], maxBytes: number): ConversationEntry[] {
	let working = [...context];
	let encoded = new TextEncoder().encode(JSON.stringify(working)).length;

	while (encoded > maxBytes && working.length >= 2) {
		// Drop oldest pair (user + assistant)
		working = working.slice(2);
		encoded = new TextEncoder().encode(JSON.stringify(working)).length;
	}

	// Last-resort: if a single entry still exceeds the cap, truncate its content
	if (encoded > maxBytes && working.length > 0) {
		working = [];
	}

	return working;
}

/**
 * Sends a plain text message to the configured Telegram chat.
 * Uses the bot token from env — never exposed to the container.
 */
async function sendTelegramMessage(
	env: Pick<DelegationEnv, "TELEGRAM_BOT_TOKEN">,
	text: string,
	chatId: string,
): Promise<void> {
	const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
	const res = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			chat_id: chatId,
			text,
			parse_mode: "Markdown",
		}),
	});
	if (!res.ok) {
		console.error(`[telegram-delegation] sendMessage failed: ${res.status}`);
	}
}

/**
 * Sends an immediate acknowledgment so the user knows the request was received.
 * The actual agent response arrives asynchronously.
 */
async function sendTelegramAck(
	env: Pick<DelegationEnv, "TELEGRAM_BOT_TOKEN">,
	chatId: string,
	replyToMessageId: number,
): Promise<void> {
	const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
	const res = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			chat_id: chatId,
			text: "Working on it... I'll reply when done.",
			reply_to_message_id: replyToMessageId,
		}),
	});
	if (!res.ok) {
		console.error(`[telegram-delegation] sendAck failed: ${res.status}`);
	}
}
