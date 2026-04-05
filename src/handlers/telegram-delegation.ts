/**
 * Telegram Ad-Hoc Delegation Handler
 *
 * Handles plain text messages from Telegram (not callback queries).
 * Flow:
 *   1. Audit-log the delegation request
 *   2. Write prompt + metadata to R2
 *   3. Refresh Google OAuth token (graceful fallback if missing/failed)
 *   4. Spawn OpenClaw container via createOpenClawContainer()
 *   5. Return — container calls /api/sandbox/delegation-callback when done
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
import {
	ACTIVE_CONTAINER_KV_KEY,
	CONTAINER_TTL_SECONDS,
	createOpenClawContainer,
} from "../container/openclaw-container";
import type { ContainerInstance } from "../container/openclaw-container";
import { buildContextEnrichment } from "../handlers/context-enrichment";
import type { HotCacheResult } from "../memory/hot-cache";
import { updateMemoryHotCache } from "../memory/hot-cache";
import { SpanAttr } from "../observability/attributes";
import { withSpan } from "../observability/tracer";
import { filterCredentials } from "../security/credential-filter";
import { validateMemoryWrite } from "../security/memory-caps";
import { scrubPii } from "../security/pii-filter";
import { AuditLogger } from "../services/audit-logger";
import { refreshReadOnlyToken } from "../services/google-oauth";
import { CONTEXT_MAX_CHARS } from "../session/types";
import type { Env } from "../types";

export interface DelegationRequest {
	chatId: string;
	messageText: string;
	messageId: number;
	replyToMessageId?: number;
	threadId?: number;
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
	| "SESSIONS_DO"
	| "TELEGRAM_BOT_TOKEN"
	| "TELEGRAM_CHAT_ID"
	| "SANDBOX_AUTH_TOKEN"
	| "WORKER_URL"
	| "CF_ACCOUNT_ID"
	| "KV"
> & {
	ENVIRONMENT?: string;
	// Google OAuth — all-or-nothing group for read-only token refresh
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	GOOGLE_REFRESH_TOKEN_READONLY?: string;
	// R2 FUSE mount credentials (S3-compatible, for container filesystem)
	R2_ACCESS_KEY_ID?: string;
	R2_SECRET_ACCESS_KEY?: string;
	// OTel tracing — passed to container for diagnostics-otel export
	OTEL_EXPORTER_OTLP_ENDPOINT?: string;
	OTEL_EXPORTER_OTLP_HEADERS_AUTH?: string;
	// Browserbase — anti-detection browsing for container_web_crawl (MOL-11)
	BROWSERBASE_API_KEY?: string;
	BROWSERBASE_PROJECT_ID?: string;
	// MEMORY.md hot cache — optional bindings (graceful skip when absent)
	R2_WORKSPACE?: R2Bucket;
	AI_GATEWAY_BASE?: string;
	GOOGLE_AI_KEY?: string;
	CF_AIG_TOKEN?: string;
};

/** Bindings required by updateMemoryHotCache — all-or-nothing group. */
export type HotCacheEnv = Pick<
	Env,
	"DB" | "R2_WORKSPACE" | "AI_GATEWAY_BASE" | "GOOGLE_AI_KEY" | "CF_AIG_TOKEN"
>;

/** Extract hot cache bindings from DelegationEnv, returning null if any are absent. */
export function tryGetHotCacheEnv(env: DelegationEnv): HotCacheEnv | null {
	if (env.R2_WORKSPACE && env.AI_GATEWAY_BASE && env.GOOGLE_AI_KEY && env.CF_AIG_TOKEN) {
		return env as HotCacheEnv;
	}
	return null;
}

/**
 * Injectable dependencies for the delegation handler.
 * Uses constructor injection because vi.mock doesn't work in @cloudflare/vitest-pool-workers.
 */
export interface DelegationDeps {
	createContainer: typeof createOpenClawContainer;
	refreshToken: typeof refreshReadOnlyToken;
	updateHotCache: (env: HotCacheEnv) => Promise<HotCacheResult>;
}

const defaultDeps: DelegationDeps = {
	createContainer: createOpenClawContainer,
	refreshToken: refreshReadOnlyToken,
	updateHotCache: updateMemoryHotCache,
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
	const sessionId = await resolveSessionId(env, request);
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
		} catch (notifyErr) {
			console.error(
				`[telegram-delegation] best-effort audit-failure notification failed: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`,
			);
		}
		return;
	}

	// Update MEMORY.md hot cache (best-effort) — ensures ad-hoc sessions get fresh memory.
	// The staleness check inside updateMemoryHotCache skips redundant LLM calls (<30 min).
	const hotCacheEnv = tryGetHotCacheEnv(env);
	if (hotCacheEnv) {
		try {
			await deps.updateHotCache(hotCacheEnv);
		} catch (hotCacheErr) {
			const errMsg = filterCredentials(
				hotCacheErr instanceof Error ? hotCacheErr.message : String(hotCacheErr),
			);
			console.error(
				`[telegram-delegation] MEMORY.md hot cache update failed (non-fatal) [req=${requestId}, session=${sessionId}]: ${errMsg}`,
			);
			try {
				await auditLogger.log({
					request_id: requestId,
					action: "telegram_delegation_hot_cache_failure",
					actor: `telegram:${request.chatId}`,
					details: JSON.stringify({ sessionId, error: errMsg }),
				});
			} catch (auditErr) {
				console.warn(
					`[telegram-delegation] Failed to audit hot cache failure: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
				);
			}
		}
	}

	let container: ContainerInstance | undefined;

	try {
		// 1. Write prompt to R2 — the /current/ prefix is where OpenClaw looks at startup
		const promptKey = `sessions/${sessionId}/current/prompt.md`;

		// Inject prior conversation context from SessionDO
		let enrichedPrompt = request.messageText;
		const doId = env.SESSIONS_DO.idFromName(request.chatId);
		const doStub = env.SESSIONS_DO.get(doId);
		try {
			const ctxRes = await doStub.fetch(
				new Request("https://do/rpc", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						method: "getContextForInjection",
						params: { sessionId, maxChars: CONTEXT_MAX_CHARS },
					}),
				}),
			);
			if (!ctxRes.ok) {
				console.warn(
					`[telegram-delegation] Context injection DO returned ${ctxRes.status} (non-fatal)`,
				);
			} else {
				const ctxData = (await ctxRes.json()) as { context?: string; error?: string };
				if (ctxData.error) {
					console.warn(`[telegram-delegation] Context injection DO error: ${ctxData.error}`);
				} else if (ctxData.context) {
					// Inject situational context from D1 (board tasks, scheduled tasks, principles)
					let situationalBlock = "";
					try {
						situationalBlock = await buildContextEnrichment(env.DB);
					} catch (enrichErr) {
						console.warn(
							`[telegram-delegation] Context enrichment failed (non-fatal): ${enrichErr instanceof Error ? enrichErr.message : String(enrichErr)}`,
						);
					}
					const situationalSection = situationalBlock ? `\n\n${situationalBlock}\n` : "\n";
					enrichedPrompt = `## Session type\nad-hoc (user message via Telegram — answer the user's question directly, do NOT run a briefing)\n\n## Prior conversation\n${ctxData.context}${situationalSection}\n## Current message\n${request.messageText}`;
				}
			}
		} catch (ctxErr) {
			console.warn(
				`[telegram-delegation] Context injection failed (non-fatal): ${ctxErr instanceof Error ? ctxErr.message : String(ctxErr)}`,
			);
		}

		// Ensure session-type marker even when no context was injected
		if (enrichedPrompt === request.messageText) {
			let situationalBlock = "";
			try {
				situationalBlock = await buildContextEnrichment(env.DB);
			} catch (enrichErr) {
				console.warn(
					`[telegram-delegation] Context enrichment failed (non-fatal): ${enrichErr instanceof Error ? enrichErr.message : String(enrichErr)}`,
				);
			}
			const situationalSection = situationalBlock ? `\n\n${situationalBlock}\n` : "";
			enrichedPrompt = `## Session type\nad-hoc (user message via Telegram — answer the user's question directly, do NOT run a briefing)${situationalSection}\n\n## Current message\n${request.messageText}`;
		}

		// Store user turn in SessionDO (best-effort)
		try {
			const turnRes = await doStub.fetch(
				new Request("https://do/rpc", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						method: "addTurn",
						params: {
							sessionId,
							role: "user",
							content: request.messageText,
							messageId: request.messageId,
						},
					}),
				}),
			);
			if (!turnRes.ok) {
				const body = await turnRes.text().catch(() => "");
				console.warn(`[telegram-delegation] addTurn returned ${turnRes.status}: ${body}`);
			}
		} catch (turnErr) {
			console.warn(
				`[telegram-delegation] Failed to store user turn (non-fatal): ${turnErr instanceof Error ? turnErr.message : String(turnErr)}`,
			);
		}

		// Invariant #4: validate memory write size before R2 put (check enriched prompt)
		const promptCapCheck = validateMemoryWrite(enrichedPrompt);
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
		await env.R2_SESSIONS.put(promptKey, enrichedPrompt);

		// 2. Write delegation metadata for callback endpoint
		//    sessionType is the authoritative source — prompt marker is defense-in-depth
		const metadataKey = `sessions/${sessionId}/current/metadata.json`;
		await env.R2_SESSIONS.put(
			metadataKey,
			JSON.stringify({
				chatId: request.chatId,
				messageId: request.messageId,
				requestId,
				source: "telegram",
				sessionType: "ad-hoc",
				createdAt: new Date().toISOString(),
			}),
		);

		// 3. Refresh Google read-only token (graceful fallback if credentials missing)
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

		// 4. Spawn OpenClaw container via createOpenClawContainer()
		const containerEnv: OpenClawContainerEnv = {
			CONTAINERS: env.CONTAINERS,
			R2_SKILLS: env.R2_SKILLS,
			R2_SESSIONS: env.R2_SESSIONS,
			SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
			WORKER_URL: env.WORKER_URL,
			CF_ACCOUNT_ID: env.CF_ACCOUNT_ID,
			R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
			R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
			OTEL_EXPORTER_OTLP_ENDPOINT: env.OTEL_EXPORTER_OTLP_ENDPOINT,
			OTEL_EXPORTER_OTLP_HEADERS_AUTH: env.OTEL_EXPORTER_OTLP_HEADERS_AUTH,
			BROWSERBASE_API_KEY: env.BROWSERBASE_API_KEY,
			BROWSERBASE_PROJECT_ID: env.BROWSERBASE_PROJECT_ID,
		};

		const spawnStart = Date.now();
		container = await withSpan(
			"container.lifecycle.spawn",
			{
				[SpanAttr.CONTAINER_SESSION_ID]: sessionId,
				[SpanAttr.REQUEST_ID]: requestId,
			},
			async (span) => {
				const c = await deps.createContainer(containerEnv, {
					sessionId,
					googleReadOnlyToken,
				});
				span.setAttribute(SpanAttr.CONTAINER_ID, c.id);
				span.setAttribute(SpanAttr.CONTAINER_SPAWN_DURATION_MS, Date.now() - spawnStart);
				return c;
			},
		);

		// 5. Track active container for Control UI proxy (non-fatal)
		try {
			await env.KV.put(ACTIVE_CONTAINER_KV_KEY, container.id, {
				expirationTtl: CONTAINER_TTL_SECONDS,
			});
		} catch (kvErr) {
			console.error(
				`[telegram-delegation] KV container tracking failed: ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
			);
		}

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
		// Container cleanup: entrypoint exits 60s after callback. onActivityExpired()
		// override self-extends while process is running, then stops on next cycle
		// after exit. Hard cap: 2h (MAX_EXTENSIONS=12 × 10m). No explicit destroy needed.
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
 * 3-tier session resolution via SessionDO:
 *   Tier 1: Thread mode — deterministic ID from chatId + threadId
 *   Tier 2: Explicit reply — look up parent message's session in DO
 *   Tier 3: Implicit continuation — 240-min sliding window via DO
 *   Fallback: new session with timestamp
 */
async function resolveSessionId(
	env: Pick<DelegationEnv, "SESSIONS_DO">,
	request: DelegationRequest,
): Promise<string> {
	// Tier 1: Thread mode
	if (request.threadId !== undefined) {
		return `tg-${request.chatId}-thread-${request.threadId}`;
	}

	const doId = env.SESSIONS_DO.idFromName(request.chatId);
	const stub = env.SESSIONS_DO.get(doId);

	// Tier 2: Explicit reply — look up parent session
	if (request.replyToMessageId !== undefined) {
		try {
			const res = await stub.fetch(
				new Request("https://do/rpc", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						method: "lookupTurnSession",
						params: { messageId: request.replyToMessageId },
					}),
				}),
			);
			if (!res.ok) {
				console.warn(`[telegram-delegation] Tier 2 DO returned ${res.status} — falling through`);
			} else {
				const data = (await res.json()) as { sessionId: string | null };
				if (data.sessionId) return data.sessionId;
			}
		} catch (err) {
			console.warn(
				`[telegram-delegation] Tier 2 session lookup failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		// Fallback: parent session archived/expired — fall through to tier 3
	}

	// Tier 3: Implicit continuation or new session (240-min sliding window)
	try {
		const res = await stub.fetch(
			new Request("https://do/rpc", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ method: "getActiveSession" }),
			}),
		);
		if (!res.ok) {
			console.warn(`[telegram-delegation] Tier 3 DO returned ${res.status} — creating new session`);
		} else {
			const data = (await res.json()) as { sessionId: string | null };
			if (data.sessionId) return data.sessionId;
		}
	} catch (err) {
		console.warn(
			`[telegram-delegation] Tier 3 session lookup failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	return `tg-${request.chatId}-${Date.now()}`;
}
