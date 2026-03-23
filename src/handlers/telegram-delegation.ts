/**
 * Telegram Ad-Hoc Delegation Handler
 *
 * Handles plain text messages from Telegram (not callback queries).
 * Flow:
 *   1. Audit-log the delegation request
 *   2. Write prompt + metadata to R2
 *   3. Send acknowledgment to Telegram immediately
 *   4. Refresh Google OAuth token (graceful fallback if missing/failed)
 *   5. Spawn OpenClaw container via createOpenClawContainer()
 *   6. Return — container calls /api/sandbox/delegation-callback when done
 *
 * Runs inside waitUntil() from the webhook handler. With the callback pattern,
 * total runtime is bounded to container spawn time (~10s), well within the
 * fetch handler waitUntil() limit. The old polling pattern was killed by the
 * runtime after ~30s — see delegation-callback.ts for the delivery phase.
 *
 * Security invariants enforced:
 *   #1 — no credentials in error messages
 *   #2 — every delegation request audit-logged
 *   #4 — prompt size validated before R2 write
 */

import type { OpenClawContainerEnv } from "../container/openclaw-container";
import { createOpenClawContainer } from "../container/openclaw-container";
import type { ContainerInstance } from "../container/openclaw-container";
import { filterCredentials } from "../security/credential-filter";
import { validateMemoryWrite } from "../security/memory-caps";
import { scrubPii } from "../security/pii-filter";
import { AuditLogger } from "../services/audit-logger";
import { refreshReadOnlyToken } from "../services/google-oauth";
import type { Env } from "../types";

export interface DelegationRequest {
	chatId: string;
	messageText: string;
	messageId: number;
	replyToMessageId?: number;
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
	sendAck: typeof sendTelegramAck;
}

const defaultDeps: DelegationDeps = {
	createContainer: createOpenClawContainer,
	refreshToken: refreshReadOnlyToken,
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
			const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
			await fetch(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chat_id: request.chatId,
					text: "Service temporarily unavailable. Please try again later.",
				}),
			});
		} catch {
			/* best-effort notification */
		}
		return;
	}

	let container: ContainerInstance | undefined;

	try {
		// 1. Write prompt to R2 — the /current/ prefix is where OpenClaw looks at startup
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
			const memCapUrl = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
			await fetch(memCapUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chat_id: request.chatId,
					text: "Your message is too long for me to process. Please try a shorter request.",
				}),
			});
			return;
		}
		await env.R2_SESSIONS.put(promptKey, request.messageText);

		// 2. Write delegation metadata for callback endpoint
		const metadataKey = `sessions/${sessionId}/current/metadata.json`;
		await env.R2_SESSIONS.put(
			metadataKey,
			JSON.stringify({
				chatId: request.chatId,
				messageId: request.messageId,
				requestId,
				source: "telegram",
				createdAt: new Date().toISOString(),
			}),
		);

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

		// 6. Container spawned — it will call /api/sandbox/delegation-callback when done
		try {
			await auditLogger.log({
				request_id: requestId,
				action: "telegram_delegation_spawned",
				actor: `telegram:${request.chatId}`,
				details: JSON.stringify({
					sessionId,
					containerId: container.id,
				}),
			});
		} catch (auditErr) {
			console.error(
				`[telegram-delegation] Failed to write spawn audit log: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
			);
		}
		// Container cleanup: entrypoint runs `sleep infinity` after callback, then
		// CF runtime auto-destroys after `defaultSleepAfter: 10m` inactivity timeout.
		// Explicit destroy is not needed — the callback handler has no DO reference.
	} catch (error) {
		// Clean up container on spawn failure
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
			const errUrl = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
			await fetch(errUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chat_id: request.chatId,
					text: "Sorry, something went wrong processing your request. Please try again.",
				}),
			});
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
