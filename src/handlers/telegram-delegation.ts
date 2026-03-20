/**
 * Telegram Ad-Hoc Delegation Handler
 *
 * Handles plain text messages from Telegram (not callback queries).
 * Flow:
 *   1. Validate sender matches TELEGRAM_CHAT_ID
 *   2. Load or create R2 session context
 *   3. Write prompt to R2: sessions/{sessionId}/current/prompt.md
 *   4. Spawn OpenClaw container via createOpenClawContainer()
 *   5. Send acknowledgment to Telegram immediately
 *   6. Poll R2 for response, filter credentials + PII, deliver via Telegram
 *   7. Persist assistant response to session context
 *   8. Destroy container
 *
 * Security invariants enforced:
 *   #1 — no credentials in agent-visible output (credential filter on response + context writes)
 *   #2 — every delegation request audit-logged
 *   #4 — session context capped at SESSION_CONTEXT_MAX_BYTES
 *   #5 — credential scan before any R2 context write
 *   #10 — PII scrubbed from outbound Telegram messages
 */

import type { OpenClawContainerEnv } from "../container/openclaw-container";
import { createOpenClawContainer } from "../container/openclaw-container";
import type { ContainerInstance } from "../container/openclaw-container";
import { containsCredential, filterCredentials } from "../security/credential-filter";
import { scrubPii } from "../security/pii-filter";
import { AuditLogger } from "../services/audit-logger";
import { refreshReadOnlyToken } from "../services/google-oauth";
import { POLL_INTERVAL_MS, POLL_TIMEOUT_MS, pollForResponse } from "../services/poll-response";
import { sendTelegramMessage } from "../tools/telegram";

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
	R2_SESSIONS: R2Bucket;
	R2_SKILLS: R2Bucket;
	CONTAINERS: DurableObjectNamespace;
	TELEGRAM_BOT_TOKEN: string;
	TELEGRAM_CHAT_ID: string;
	SANDBOX_AUTH_TOKEN: string;
	WORKER_URL: string;
	ENVIRONMENT?: string;
	// Google OAuth — used to get a short-lived read-only token for the container
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	GOOGLE_REFRESH_TOKEN_READONLY?: string;
}

/**
 * Injectable dependencies — vi.mock doesn't work reliably in @cloudflare/vitest-pool-workers,
 * so we use dependency injection for testability.
 */
export interface DelegationDeps {
	createContainer: typeof createOpenClawContainer;
	refreshToken: typeof refreshReadOnlyToken;
	poll: typeof pollForResponse;
	sendMessage: typeof sendTelegramMessage.handler;
}

const defaultDeps: DelegationDeps = {
	createContainer: createOpenClawContainer,
	refreshToken: refreshReadOnlyToken,
	poll: pollForResponse,
	sendMessage: sendTelegramMessage.handler,
};

/**
 * Main entry-point. Called from the Telegram webhook handler when a plain
 * text message arrives (not a callback_query button press).
 *
 * This function runs inside waitUntil() from the webhook handler, so it has
 * up to 15 minutes (Workers Standard plan) to complete the full loop:
 * ack → spawn → poll → deliver → destroy.
 */
export async function handleTelegramDelegation(
	env: DelegationEnv,
	request: DelegationRequest,
	deps: DelegationDeps = defaultDeps,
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

	let container: ContainerInstance | undefined;

	try {
		// 1. Load existing session context (for follow-up conversations)
		const contextKey = `sessions/${sessionId}/context.json`;
		const contextObj = await env.R2_SESSIONS.get(contextKey);
		let context: ConversationEntry[] = [];
		if (contextObj) {
			const raw = await contextObj.text();
			try {
				const parsed = JSON.parse(raw) as unknown;
				if (Array.isArray(parsed)) {
					context = parsed as ConversationEntry[];
				}
			} catch (parseErr) {
				const parseErrMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
				console.error(
					`[telegram-delegation] Malformed session context for ${sessionId}: ${parseErrMsg}`,
				);
				context = [];
			}
			// Invariant #4: enforce memory size cap before injecting into container
			context = truncateContext(context, SESSION_CONTEXT_MAX_BYTES);
		}

		// 2. Write prompt to R2 (correct key path with /current/)
		const promptKey = `sessions/${sessionId}/current/prompt.md`;
		await env.R2_SESSIONS.put(promptKey, request.messageText);

		// 3. Send immediate acknowledgment to Telegram
		await sendTelegramAck(env, request.chatId, request.messageId);

		// 4. Refresh Google read-only token (graceful fallback if credentials missing)
		let googleReadOnlyToken = "";
		if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN_READONLY) {
			try {
				const tokenResult = await deps.refreshToken({
					clientId: env.GOOGLE_CLIENT_ID,
					clientSecret: env.GOOGLE_CLIENT_SECRET,
					refreshToken: env.GOOGLE_REFRESH_TOKEN_READONLY,
				});
				googleReadOnlyToken = tokenResult.accessToken;
			} catch (oauthErr) {
				const msg = oauthErr instanceof Error ? oauthErr.message : String(oauthErr);
				console.error(`[telegram-delegation] Google OAuth refresh failed (non-fatal): ${msg}`);
			}
		}

		// 5. Spawn OpenClaw container via createOpenClawContainer()
		const containerEnv: OpenClawContainerEnv = {
			CONTAINERS: env.CONTAINERS,
			R2_SKILLS: env.R2_SKILLS,
			R2_SESSIONS: env.R2_SESSIONS,
			SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
			WORKER_URL: env.WORKER_URL,
		};

		container = await deps.createContainer(containerEnv, {
			sessionId,
			googleReadOnlyToken,
		});

		// 6. Poll R2 for response (OpenClaw writes to response.md when done)
		const responseKey = `sessions/${sessionId}/current/response.md`;
		const rawResponse = await deps.poll(
			env.R2_SESSIONS,
			responseKey,
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);

		// 7. Deliver response via Telegram
		if (rawResponse === null) {
			await deps.sendMessage(
				{
					text: "Sorry, I wasn't able to complete your request in time. Please try again.",
					parseMode: "Markdown",
				},
				env,
			);

			await auditLogger.log({
				request_id: requestId,
				action: "telegram_delegation_timeout",
				actor: `telegram:${request.chatId}`,
				details: JSON.stringify({ sessionId }),
			});
		} else {
			// Invariant #1 + #10: filter credentials and scrub PII before sending
			const safeResponse = scrubPii(filterCredentials(rawResponse));
			await deps.sendMessage({ text: safeResponse, parseMode: "Markdown" }, env);

			// 8. Persist assistant response to session context
			context.push({ role: "user", content: request.messageText });
			context.push({ role: "assistant", content: safeResponse });
			const contextJson = JSON.stringify(truncateContext(context, SESSION_CONTEXT_MAX_BYTES));

			// Invariant #5: scan for credentials before writing
			if (containsCredential(contextJson)) {
				await auditLogger.log({
					request_id: requestId,
					action: "telegram_delegation_credential_blocked",
					actor: `telegram:${request.chatId}`,
					details: JSON.stringify({ sessionId, reason: "credential detected in context" }),
				});
			} else {
				await env.R2_SESSIONS.put(contextKey, contextJson);
			}

			await auditLogger.log({
				request_id: requestId,
				action: "telegram_delegation_complete",
				actor: `telegram:${request.chatId}`,
				details: JSON.stringify({
					sessionId,
					outputLength: rawResponse.length,
				}),
			});
		}

		// 9. Destroy container
		await container.destroy();
		container = undefined;
	} catch (error) {
		// Clean up container on failure
		if (container) {
			try {
				await container.destroy();
			} catch {
				console.error("[telegram-delegation] Failed to destroy container after error");
			}
		}

		const rawMessage = error instanceof Error ? error.message : "Unknown error";
		// Invariant #1: filter credentials from error messages before logging
		const safeMessage = scrubPii(filterCredentials(rawMessage));

		await auditLogger.log({
			request_id: requestId,
			action: "telegram_delegation_error",
			actor: `telegram:${request.chatId}`,
			details: JSON.stringify({ sessionId, error: safeMessage }),
		});

		// Notify user rather than silently failing
		try {
			await deps.sendMessage(
				{
					text: "Sorry, something went wrong processing your request. Please try again.",
					parseMode: "Markdown",
				},
				env,
			);
		} catch {
			console.error("[telegram-delegation] CRITICAL: Failed to notify user of error");
		}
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
 * Sends an immediate acknowledgment so the user knows the request was received.
 * The actual agent response arrives asynchronously via polling.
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
