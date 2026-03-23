/**
 * Telegram Ad-Hoc Delegation Handler
 *
 * Handles plain text messages from Telegram (not callback queries).
 * Flow:
 *   1. Audit-log the delegation request
 *   2. Load or create R2 session context
 *   3. Write prompt to R2: sessions/{sessionId}/current/prompt.md
 *   4. Send acknowledgment to Telegram immediately
 *   5. Refresh Google OAuth token (graceful fallback if missing/failed)
 *   6. Spawn OpenClaw container via createOpenClawContainer()
 *   7. Poll R2 for response, filter credentials + PII, deliver via Telegram
 *   8. Persist assistant response to session context
 *   9. Destroy container
 *
 * Runs inside waitUntil() from the webhook handler — up to 15 minutes
 * (Workers Standard plan). In practice, the poll timeout (5 min) plus
 * container lifecycle bounds total runtime well below that limit.
 *
 * Security invariants enforced:
 *   #1 — no credentials in agent-visible output (credential filter on response + context writes)
 *   #2 — every delegation request audit-logged at every outcome (success, timeout, error, credential-blocked)
 *   #4 — session context capped at SESSION_CONTEXT_MAX_BYTES
 *   #5 — credential scan before any R2 context write
 *   #10 — PII scrubbed from outbound Telegram messages
 */

import type { OpenClawContainerEnv } from "../container/openclaw-container";
import { createOpenClawContainer } from "../container/openclaw-container";
import type { ContainerInstance } from "../container/openclaw-container";
import { containsCredential, filterCredentials } from "../security/credential-filter";
import { validateMemoryWrite } from "../security/memory-caps";
import { scrubPii } from "../security/pii-filter";
import { AuditLogger } from "../services/audit-logger";
import { refreshReadOnlyToken } from "../services/google-oauth";
import { POLL_INTERVAL_MS, POLL_TIMEOUT_MS, pollForResponse } from "../services/poll-response";
import { sendTelegramMessage } from "../tools/telegram";
import type { Env } from "../types";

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

/**
 * Subset of Env needed by this handler — derived via Pick to prevent
 * silent field name/type divergence from the parent Env type.
 * Google OAuth fields are optional (graceful fallback when missing).
 */
export type DelegationEnv = Pick<
	Env,
	| "DB"
	| "R2_SESSIONS"
	| "R2_SKILLS"
	| "CONTAINERS"
	| "TELEGRAM_BOT_TOKEN"
	| "TELEGRAM_CHAT_ID"
	| "SANDBOX_AUTH_TOKEN"
	| "WORKER_URL"
	| "CF_ACCOUNT_ID"
> & {
	ENVIRONMENT?: string;
	// Google OAuth — all-or-nothing group for read-only token refresh
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	GOOGLE_REFRESH_TOKEN_READONLY?: string;
	// R2 FUSE mount credentials (S3-compatible, for container filesystem)
	R2_ACCESS_KEY_ID?: string;
	R2_SECRET_ACCESS_KEY?: string;
};

/**
 * Injectable dependencies for the delegation handler.
 * Uses constructor injection because vi.mock doesn't work in @cloudflare/vitest-pool-workers.
 */
export interface DelegationDeps {
	createContainer: typeof createOpenClawContainer;
	refreshToken: typeof refreshReadOnlyToken;
	poll: typeof pollForResponse;
	sendMessage: typeof sendTelegramMessage.handler;
	sendAck: typeof sendTelegramAck;
}

const defaultDeps: DelegationDeps = {
	createContainer: createOpenClawContainer,
	refreshToken: refreshReadOnlyToken,
	poll: pollForResponse,
	sendMessage: sendTelegramMessage.handler,
	sendAck: sendTelegramAck,
};

/**
 * Main entry-point. Called from the Telegram webhook handler when a plain
 * text message arrives (not a callback_query button press).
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
	try {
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
	} catch (auditErr) {
		console.error(
			`[telegram-delegation] SECURITY: initial audit failed — blocking delegation: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
		);
		// Fail-closed: if we can't audit, we shouldn't proceed
		try {
			await deps.sendMessage(
				{ text: "Service temporarily unavailable. Please try again later." },
				env,
			);
		} catch {
			/* best-effort notification */
		}
		return;
	}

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
				// Audit-log context corruption so operators can investigate
				const parseErrMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
				console.error(
					`[telegram-delegation] Malformed session context for ${sessionId}: ${parseErrMsg}`,
				);
				try {
					await auditLogger.log({
						request_id: requestId,
						action: "telegram_delegation_context_corrupt",
						actor: `telegram:${request.chatId}`,
						details: JSON.stringify({ sessionId, error: parseErrMsg }),
					});
				} catch (auditErr) {
					console.error(
						`[telegram-delegation] Failed to audit context corruption: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
					);
				}
				context = [];
			}
			// Invariant #4: enforce memory size cap before injecting into container
			context = truncateContext(context, SESSION_CONTEXT_MAX_BYTES);
		}

		// 2. Write prompt to R2 — the /current/ prefix is where OpenClaw looks at startup
		const promptKey = `sessions/${sessionId}/current/prompt.md`;
		// Invariant #4: validate memory write size before R2 put
		const promptCapCheck = validateMemoryWrite(request.messageText);
		if (!promptCapCheck.allowed) {
			console.warn(
				`[telegram-delegation] Prompt exceeds memory cap for ${sessionId}: ${promptCapCheck.reason}`,
			);
			await auditLogger.log({
				request_id: requestId,
				action: "telegram_delegation_memory_cap",
				actor: `telegram:${request.chatId}`,
				details: JSON.stringify({ sessionId, reason: promptCapCheck.reason }),
			});
			await deps.sendMessage(
				{ text: "Your message is too long for me to process. Please try a shorter request." },
				env,
			);
			return;
		}
		await env.R2_SESSIONS.put(promptKey, request.messageText);

		// 3. Send immediate acknowledgment to Telegram
		await deps.sendAck(env, request.chatId, request.messageId);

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
				// Audit-log so operators know token refresh needs attention
				try {
					await auditLogger.log({
						request_id: requestId,
						action: "telegram_delegation_oauth_failure",
						actor: `telegram:${request.chatId}`,
						details: JSON.stringify({ sessionId, error: filterCredentials(msg) }),
					});
				} catch (auditErr) {
					console.error(
						`[telegram-delegation] Failed to audit OAuth failure: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
					);
				}
			}
		}

		// 5. Spawn OpenClaw container via createOpenClawContainer()
		const containerEnv: OpenClawContainerEnv = {
			CONTAINERS: env.CONTAINERS,
			R2_SKILLS: env.R2_SKILLS,
			R2_SESSIONS: env.R2_SESSIONS,
			SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
			WORKER_URL: env.WORKER_URL,
			CF_ACCOUNT_ID: env.CF_ACCOUNT_ID,
			R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
			R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
		};

		container = await deps.createContainer(containerEnv, {
			sessionId,
			googleReadOnlyToken,
		});

		// 6. Poll R2 for response (OpenClaw writes to response.md when done)
		const responseKey = `sessions/${sessionId}/current/response.md`;

		// Audit poll start — closes the diagnostic black hole between spawn and result
		await auditLogger.logBestEffort({
			request_id: requestId,
			action: "telegram_delegation_poll_start",
			actor: `telegram:${request.chatId}`,
			details: JSON.stringify({ sessionId, responseKey, timeoutMs: POLL_TIMEOUT_MS }),
		});

		const rawResponse = await deps.poll(
			env.R2_SESSIONS,
			responseKey,
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);

		// Audit poll completion — if poll_start exists but poll_done doesn't, the handler died
		await auditLogger.logBestEffort({
			request_id: requestId,
			action: "telegram_delegation_poll_done",
			actor: `telegram:${request.chatId}`,
			details: JSON.stringify({
				sessionId,
				outcome: rawResponse === null ? "timeout" : "found",
				responseLength: rawResponse?.length ?? 0,
			}),
		});

		// 7. Deliver response via Telegram
		if (rawResponse === null) {
			// Explicit try/catch — if this throws, the outer catch tries ANOTHER
			// sendMessage which may also fail, leaving the user with no feedback.
			try {
				await deps.sendMessage(
					{ text: "Sorry, I wasn't able to complete your request in time. Please try again." },
					env,
				);
			} catch (sendErr) {
				console.error(
					`[telegram-delegation] Failed to send timeout notification: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
				);
			}

			try {
				await auditLogger.log({
					request_id: requestId,
					action: "telegram_delegation_timeout",
					actor: `telegram:${request.chatId}`,
					details: JSON.stringify({ sessionId }),
				});
			} catch (auditErr) {
				console.error(
					`[telegram-delegation] Failed to write timeout audit log: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
				);
			}
		} else {
			// Invariant #1 + #10: filter credentials and scrub PII before sending
			let safeResponse = scrubPii(filterCredentials(rawResponse));

			// Strip debug JSON log lines from old container images that leak stderr
			// into response.md. Real LLM responses don't start with {"time":
			if (safeResponse.startsWith('{"time":') || safeResponse.startsWith('{"level":')) {
				const lines = safeResponse.split("\n");
				const nonJsonLines = lines.filter((l) => !l.startsWith("{") || !l.includes('"subsystem"'));
				safeResponse =
					nonJsonLines.join("\n").trim() ||
					"Agent processed the request but the response was filtered. Please try again.";
			}

			// No parseMode — agent responses may contain Markdown-conflicting chars
			// that cause Telegram 400 (e.g., unmatched _ * [ ] in JSON/code output)
			try {
				await deps.sendMessage({ text: safeResponse }, env);
			} catch (sendErr) {
				console.error(
					`[telegram-delegation] Failed to deliver response to Telegram: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
				);
				await auditLogger.logBestEffort({
					request_id: requestId,
					action: "telegram_delegation_send_failed",
					actor: `telegram:${request.chatId}`,
					details: JSON.stringify({
						sessionId,
						error: filterCredentials(sendErr instanceof Error ? sendErr.message : String(sendErr)),
						responseLength: safeResponse.length,
					}),
				});
			}

			// 8. Persist assistant response to session context (non-critical — failures
			// should not send the user a confusing error after response was already delivered)
			context.push({ role: "user", content: request.messageText });
			context.push({ role: "assistant", content: safeResponse });
			const contextJson = JSON.stringify(truncateContext(context, SESSION_CONTEXT_MAX_BYTES));

			// Invariant #4: validate memory write size before R2 put
			const contextCapCheck = validateMemoryWrite(contextJson);
			if (!contextCapCheck.allowed) {
				console.warn(
					`[telegram-delegation] Context exceeds memory cap for ${sessionId}: ${contextCapCheck.reason}`,
				);
				// Skip the write but don't fail the request — context is non-critical
			} else if (containsCredential(contextJson)) {
				// Invariant #5: scan for credentials before writing
				await auditLogger.logBestEffort({
					request_id: requestId,
					action: "telegram_delegation_credential_blocked",
					actor: `telegram:${request.chatId}`,
					details: JSON.stringify({ sessionId, reason: "credential detected in context" }),
				});
			} else {
				try {
					await env.R2_SESSIONS.put(contextKey, contextJson);
				} catch (ctxErr) {
					console.error(
						`[telegram-delegation] Non-critical: failed to persist session context for ${sessionId}: ${ctxErr instanceof Error ? ctxErr.message : String(ctxErr)}`,
					);
				}
			}

			await auditLogger.logBestEffort({
				request_id: requestId,
				action: "telegram_delegation_complete",
				actor: `telegram:${request.chatId}`,
				details: JSON.stringify({
					sessionId,
					containerId: container.id,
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
			} catch (destroyErr) {
				const detail = destroyErr instanceof Error ? destroyErr.message : String(destroyErr);
				console.error(
					`[telegram-delegation] Failed to destroy container ${container.id}: ${detail}`,
				);
			}
		}

		const rawMessage = error instanceof Error ? error.message : "Unknown error";
		// Invariant #1: filter credentials from error messages before logging
		const safeMessage = scrubPii(filterCredentials(rawMessage));

		// Wrap audit log in try/catch to prevent D1 failure from blocking user notification
		try {
			await auditLogger.log({
				request_id: requestId,
				action: "telegram_delegation_error",
				actor: `telegram:${request.chatId}`,
				details: JSON.stringify({
					sessionId,
					containerId: container?.id,
					error: safeMessage,
				}),
			});
		} catch (auditErr) {
			console.error(
				`[telegram-delegation] Failed to write error audit log: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
			);
		}

		// Notify user rather than silently failing
		try {
			await deps.sendMessage(
				{ text: "Sorry, something went wrong processing your request. Please try again." },
				env,
			);
		} catch (notifyErr) {
			const detail = notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
			console.error(
				`[telegram-delegation] CRITICAL: Failed to notify user of error — notification: ${filterCredentials(detail)}, original: ${safeMessage}`,
			);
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
 * Throws on configuration errors (401/400) since they indicate a broken setup
 * that will affect all subsequent Telegram sends. Swallows transient errors (5xx)
 * since the ack is non-critical to the main flow.
 */
export async function sendTelegramAck(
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
			text: "🏛️ On it, Chief.",
			reply_to_message_id: replyToMessageId,
		}),
	});
	if (!res.ok) {
		const body = await res.text().catch(() => "");
		if (res.status === 401 || res.status === 400) {
			throw new Error(`Telegram ack failed with ${res.status} (configuration error): ${body}`);
		}
		console.error(`[telegram-delegation] sendAck failed: ${res.status} — ${body}`);
	}
}
