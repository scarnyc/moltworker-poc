/**
 * Scheduled Briefing Pipeline — OpenClaw-driven
 *
 * CF Cron trigger -> load skill -> refresh Google token ->
 * write prompt to R2 -> spawn container (OpenClaw runs autonomously) ->
 * poll R2 for response -> filter credentials -> send via Telegram.
 *
 * Security Invariants maintained:
 *   #1 — filterCredentials() strips cred patterns from response before Telegram send
 *   #2 — every stage audited in D1 via AuditLogger
 *   #9 — rate limiting delegated to AI Gateway; one concurrent session
 *   #11 — OpenClaw iteration limit + container defaultSleepAfter (10m) + poll timeout (5 min)
 */

import type { OpenClawContainerEnv } from "../container/openclaw-container";
import { createOpenClawContainer } from "../container/openclaw-container";
import { filterCredentials } from "../security/credential-filter";
import { AuditLogger } from "../services/audit-logger";
import { refreshReadOnlyToken } from "../services/google-oauth";
import { loadSkillContext } from "../skills/loader";
import { sendTelegramMessage } from "../tools/telegram";
import type { Env } from "../types";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 10_000; // 10 seconds
const POLL_TIMEOUT_MS = 300_000; // 5 minutes

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Poll R2 for a response file, returning its text content or null on timeout. */
async function pollForResponse(
	r2: R2Bucket,
	key: string,
	timeoutMs: number,
	intervalMs: number,
): Promise<string | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const obj = await r2.get(key);
		if (obj) {
			return obj.text();
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	return null;
}

// ---------------------------------------------------------------------------
// Public handler
// ---------------------------------------------------------------------------

export async function handleScheduled(env: Env, ctx: ExecutionContext): Promise<void> {
	const requestId = crypto.randomUUID();
	const logger = new AuditLogger(env.DB);

	await logger.log({
		request_id: requestId,
		action: "scheduled_briefing",
		actor: "cron",
		details: JSON.stringify({ trigger: "30 11 * * *" }),
	});

	let container: Awaited<ReturnType<typeof createOpenClawContainer>> | undefined;

	try {
		// 1. Load skill context (metadata + prompt + tools)
		const skill = await loadSkillContext("comprehensive-update", env.KV, env.R2_SKILLS);

		// 2. Refresh short-lived Google read-only token for container
		const googleToken = await refreshReadOnlyToken({
			clientId: env.GOOGLE_CLIENT_ID,
			clientSecret: env.GOOGLE_CLIENT_SECRET,
			refreshToken: env.GOOGLE_REFRESH_TOKEN_READONLY,
		});

		// 3. Write skill prompt to R2 so OpenClaw finds it at startup
		const sessionId = `briefing-${new Date().toISOString().slice(0, 10)}-${requestId.slice(0, 8)}`;
		const promptKey = `sessions/${sessionId}/current/prompt.md`;
		await env.R2_SESSIONS.put(promptKey, skill.prompt);

		// 4. Spawn container — OpenClaw starts, finds prompt, runs autonomously
		const containerEnv: OpenClawContainerEnv = {
			CONTAINERS: env.CONTAINERS,
			R2_SKILLS: env.R2_SKILLS,
			R2_SESSIONS: env.R2_SESSIONS,
			SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
			WORKER_URL: env.WORKER_URL,
		};

		container = await createOpenClawContainer(containerEnv, {
			sessionId,
			googleReadOnlyToken: googleToken.accessToken,
		});

		// 5. Poll R2 for response (OpenClaw writes to response.md when done)
		const responseKey = `sessions/${sessionId}/current/response.md`;
		const rawResponse = await pollForResponse(
			env.R2_SESSIONS,
			responseKey,
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);

		// 6. Send briefing via Telegram
		if (rawResponse === null) {
			await sendTelegramMessage.handler(
				{
					text: "Briefing timed out — OpenClaw did not produce a response within 5 minutes.",
					parseMode: "Markdown",
				},
				env,
			);
		} else {
			const briefing = filterCredentials(rawResponse);
			await sendTelegramMessage.handler({ text: briefing, parseMode: "Markdown" }, env);
		}

		await logger.log({
			request_id: requestId,
			action: "scheduled_briefing_complete",
			actor: "cron",
			details: JSON.stringify({
				sessionId,
				timedOut: rawResponse === null,
				outputLength: rawResponse?.length ?? 0,
			}),
		});

		// 7. Clean up container
		ctx.waitUntil(container.destroy().catch(() => {}));
	} catch (error) {
		// Clean up container on failure
		if (container) {
			try {
				await container.destroy();
			} catch {
				console.error("[scheduled] Failed to destroy container after error");
			}
		}

		const rawMessage = error instanceof Error ? error.message : "Unknown error";
		const safeMessage = filterCredentials(rawMessage);

		await logger.log({
			request_id: requestId,
			action: "scheduled_briefing_error",
			actor: "cron",
			details: JSON.stringify({ error: safeMessage }),
		});

		// Notify operator of failure without leaking credentials
		try {
			await sendTelegramMessage.handler(
				{ text: `Scheduled briefing failed: ${safeMessage}`, parseMode: "Markdown" },
				env,
			);
		} catch (telegramErr) {
			const detail = telegramErr instanceof Error ? telegramErr.message : String(telegramErr);
			console.error(
				`[scheduled] CRITICAL: Failed to send error notification to Telegram: ${filterCredentials(detail)}`,
			);
		}
	}
}
